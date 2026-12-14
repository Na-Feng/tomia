import { after, test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { Database } from "../src/db.js";
import { ArtifactStore } from "../src/artifacts.js";
import { AssistantStore } from "../src/assistants.js";
import { ProviderStore } from "../src/providers.js";
import { TomiaClient } from "../src/rpc-client.js";
import { ASSISTANT_LIMITS } from "../src/assistant-schemas.js";
import { cleanup, makeRepo } from "./helpers.js";
import type { AssistantRecord } from "../src/types.js";

after(cleanup);

const profile = { engine: "codex" as const, provider_source: "native" as const, model: "gpt-5" };

function input(name: string, extras: Record<string, unknown> = {}): Parameters<AssistantStore["save"]>[0] {
  return {
    name,
    avatar: { kind: "preset", key: "role-executor" },
    profile,
    system_prompt: "你是助手",
    access: "write",
    ...extras,
  } as Parameters<AssistantStore["save"]>[0];
}

const pngBytes = (size = 128): Buffer => {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([header, Buffer.alloc(Math.max(0, size - header.length), 1)]);
};

async function withStore(fn: (ctx: { store: AssistantStore; artifacts: ArtifactStore; db: Database }) => Promise<void>): Promise<void> {
  const root = await makeRepo("assistants");
  const db = new Database(resolve(root, "state.db"));
  try {
    const artifacts = new ArtifactStore(resolve(root, "artifacts"), db);
    const providers = new ProviderStore(db, resolve(root, "runtime"));
    await fn({ store: new AssistantStore(db, artifacts, undefined, providers), artifacts, db });
  } finally {
    db.close();
  }
}

test("assistant store saves, lists, renames uniquely, duplicates and deletes", async () => {
  await withStore(async ({ store }) => {
    const first = store.save(input("审查员"));
    assert.equal(first.id.startsWith("ast-"), true);
    assert.equal(first.enabled, true);
    assert.equal(first.access, "write");

    assert.throws(() => store.save(input("审查员")), /名称已存在/);
    store.save(input("Reviewer"));
    assert.throws(() => store.save(input("reviewer")), /名称已存在/);

    const second = store.save(input("测试工程师", { access: "read_only" }));
    const list = store.list();
    assert.equal(list.length, 3);
    assert.deepEqual(new Set(list.map((item) => item.name)), new Set(["审查员", "测试工程师", "Reviewer"]));

    const copy = store.duplicate(first.id);
    assert.notEqual(copy.id, first.id);
    assert.equal(copy.name, "审查员 副本");
    assert.equal(copy.access, first.access);
    const copy2 = store.duplicate(first.id);
    assert.equal(copy2.name, "审查员 副本 2");

    const updated = store.save({ ...input("审查员", { id: first.id }), name: "审查长" });
    assert.equal(updated.name, "审查长");
    assert.equal(updated.created_at, first.created_at);
    assert.equal(store.list().length, 5);

    store.delete(first.id);
    assert.equal(store.get(first.id), undefined);
    assert.throws(() => store.delete(first.id), /不存在/);
  });
});

test("assistant store enforces name rules, limits, and profile combinations", async () => {
  await withStore(async ({ store }) => {
    assert.throws(() => store.save(input("")), /不能为空/);
    assert.throws(() => store.save(input("名字 带空格")), /空白或 @/);
    assert.throws(() => store.save(input("@提及")), /空白或 @/);
    assert.throws(() => store.save(input("x".repeat(ASSISTANT_LIMITS.maxName + 1))), /Too big|at most/);

    assert.throws(() => store.save(input("越界提示", { system_prompt: "x".repeat(ASSISTANT_LIMITS.maxPrompt + 1) })), /Too big|at most/);

    assert.throws(
      () => store.save(input("反重力自定义", { profile: { engine: "antigravity", provider_source: "custom", provider_id: "cp-x" } })),
      /Antigravity/,
    );
    assert.throws(
      () => store.save(input("缺供应商", { profile: { engine: "codex", provider_source: "custom" } })),
      /provider_id/,
    );
    assert.throws(
      () => store.save(input("供应商不存在", { profile: { engine: "codex", provider_source: "custom", provider_id: "cp-missing" } })),
      /不存在/,
    );

    for (let index = 0; index < ASSISTANT_LIMITS.maxAssistants; index += 1) {
      store.save(input(`助手${index}`));
    }
    assert.throws(() => store.save(input("超限助手")), /最多只能创建/);
  });
});

test("assistant avatar validation accepts images only within size limits", async () => {
  await withStore(async ({ store, artifacts }) => {
    const image = artifacts.putImage(pngBytes(256), "assistant-avatar", "avatar.png");
    const saved = store.save(input("带图助手", { avatar: { kind: "image", artifact_uri: image.uri } }));
    assert.equal(saved.avatar.kind, "image");

    assert.throws(
      () => store.save(input("坏图", { avatar: { kind: "image", artifact_uri: "artifact://image/none/0/deadbeef.png" } })),
      /头像图片不存在/,
    );

    const text = artifacts.put("text/plain", "not an image", "assistant-avatar");
    assert.throws(
      () => store.save(input("文本头像", { avatar: { kind: "image", artifact_uri: text.uri } })),
      /必须是图片/,
    );

    const big = artifacts.putImage(pngBytes(ASSISTANT_LIMITS.maxAvatarBytes + 1024), "assistant-avatar", "big.png");
    assert.throws(
      () => store.save(input("大头像", { avatar: { kind: "image", artifact_uri: big.uri } })),
      /头像不能超过/,
    );
  });
});

test("assistant RPC CRUD, bootstrap payload and schema rejection work end to end", async () => {
  const root = await makeRepo("assistants-rpc");
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  const client = new TomiaClient(daemon.paths.socket);
  await client.connect();
  try {
    const created = await client.request<AssistantRecord>("assistant.save", {
      name: "文档撰写", avatar: { kind: "emoji", value: "✍️", tone: "violet" }, profile, system_prompt: "写文档", access: "write",
    });
    const list = await client.request<AssistantRecord[]>("assistant.list");
    assert.equal(list.some((item) => item.id === created.id), true);

    const boot = await client.request<{ assistants: AssistantRecord[] }>("bootstrap", {});
    assert.equal(boot.assistants.some((item) => item.id === created.id), true);

    const copy = await client.request<AssistantRecord>("assistant.duplicate", { id: created.id });
    assert.notEqual(copy.id, created.id);
    const removed = await client.request<{ ok: boolean }>("assistant.delete", { id: copy.id });
    assert.equal(removed.ok, true);

    await assert.rejects(
      () => client.request("assistant.save", { name: "缺少权限", avatar: { kind: "preset", key: "role-executor" }, profile }),
      /Invalid params/,
    );
    await assert.rejects(
      () => client.request("assistant.save", { name: "坏供应商", avatar: { kind: "preset", key: "role-executor" }, profile: { engine: "antigravity", provider_source: "custom", provider_id: "cp-x" }, access: "write" }),
      /Antigravity/,
    );
  } finally {
    client.close();
    await daemon.stop();
  }
});
