import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import type { ArtifactStore } from "./artifacts.js";
import type { ProviderStore } from "./providers.js";
import { assertEngineProviderSource } from "./providers.js";
import { ASSISTANT_LIMITS, assistantSaveInputSchema, normalizeAssistantName, parseAssistantRecord, type AssistantSaveInput } from "./assistant-schemas.js";
import type { AssistantRecord, CollabRoleProfile } from "./types.js";

const KIND = "assistant";

export type AssistantListEntry = AssistantRecord & { invalid?: string };

export class AssistantStore {
  constructor(
    private readonly db: Database,
    private readonly artifacts: ArtifactStore,
    private readonly log?: Logger,
    private readonly providers?: ProviderStore,
  ) {}

  list(): AssistantListEntry[] {
    return this.db.list<AssistantRecord>(KIND)
      .map((record) => {
        const reason = this.invalidReason(record);
        return { ...record, ...(reason ? { invalid: reason } : {}) };
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  get(id: string): AssistantRecord | undefined {
    const record = this.db.get<AssistantRecord>(KIND, id);
    return record ? parseAssistantRecord(record) : undefined;
  }

  save(input: AssistantSaveInput): AssistantRecord {
    const parsed = assistantSaveInputSchema.parse(input);
    const existing = parsed.id ? this.db.get<AssistantRecord>(KIND, parsed.id) : undefined;
    if (parsed.id && !existing) throw new Error(`助手不存在：${parsed.id}`);
    this.assertNameAvailable(parsed.name, parsed.id);
    if (!existing && this.db.list<AssistantRecord>(KIND).length >= ASSISTANT_LIMITS.maxAssistants) {
      throw new Error(`最多只能创建 ${ASSISTANT_LIMITS.maxAssistants} 个助手`);
    }
    this.assertProfile(parsed.profile);
    if (parsed.avatar.kind === "image") this.assertAvatar(parsed.avatar.artifact_uri);
    const now = new Date().toISOString();
    const record: AssistantRecord = {
      id: existing?.id ?? `ast-${randomUUID().slice(0, 8)}`,
      name: parsed.name,
      avatar: parsed.avatar,
      ...(parsed.description ? { description: parsed.description } : {}),
      profile: { ...parsed.profile } as CollabRoleProfile,
      system_prompt: parsed.system_prompt,
      access: parsed.access,
      enabled: parsed.enabled ?? existing?.enabled ?? true,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.db.put(KIND, record.id, record);
    this.db.append("assistant.saved", { assistant: record });
    this.log?.info("assistant.saved", { assistant_id: record.id, engine: record.profile.engine, access: record.access });
    return record;
  }

  delete(id: string): void {
    const record = this.db.get<AssistantRecord>(KIND, id);
    if (!record) throw new Error(`助手不存在：${id}`);
    this.db.delete(KIND, id);
    this.db.append("assistant.deleted", { assistant_id: id });
    this.log?.info("assistant.deleted", { assistant_id: id });
  }

  duplicate(id: string): AssistantRecord {
    const source = this.db.get<AssistantRecord>(KIND, id);
    if (!source) throw new Error(`助手不存在：${id}`);
    if (this.db.list<AssistantRecord>(KIND).length >= ASSISTANT_LIMITS.maxAssistants) {
      throw new Error(`最多只能创建 ${ASSISTANT_LIMITS.maxAssistants} 个助手`);
    }
    const base = `${source.name} 副本`.slice(0, ASSISTANT_LIMITS.maxName);
    let name = base;
    for (let index = 2; this.nameTaken(name); index += 1) {
      const suffix = ` ${index}`;
      name = `${base.slice(0, ASSISTANT_LIMITS.maxName - suffix.length)}${suffix}`;
    }
    const now = new Date().toISOString();
    const record: AssistantRecord = {
      ...source,
      id: `ast-${randomUUID().slice(0, 8)}`,
      name,
      created_at: now,
      updated_at: now,
    };
    this.db.put(KIND, record.id, record);
    this.db.append("assistant.saved", { assistant: record });
    this.log?.info("assistant.saved", { assistant_id: record.id, duplicate_of: id });
    return record;
  }

  private assertNameAvailable(name: string, selfId?: string): void {
    const normalized = normalizeAssistantName(name);
    const clash = this.db.list<AssistantRecord>(KIND)
      .find((record) => record.id !== selfId && normalizeAssistantName(record.name) === normalized);
    if (clash) throw new Error(`助手名称已存在：${name}`);
  }

  private nameTaken(name: string): boolean {
    const normalized = normalizeAssistantName(name);
    return this.db.list<AssistantRecord>(KIND).some((record) => normalizeAssistantName(record.name) === normalized);
  }

  private assertProfile(profile: AssistantSaveInput["profile"]): void {
    assertEngineProviderSource(profile.engine, profile.provider_source);
    if (profile.provider_source === "custom") {
      if (!profile.provider_id) throw new Error("选择自定义供应商时缺少 provider_id");
      if (this.providers && !this.providers.getRecord(profile.provider_id)) throw new Error("所选自定义供应商不存在或已删除");
    }
  }

  private assertAvatar(uri: string): void {
    const artifact = this.db.artifact(uri);
    if (!artifact) throw new Error("头像图片不存在，请重新上传");
    if (!artifact.type.startsWith("image/")) throw new Error("头像必须是图片文件");
    if (artifact.size > ASSISTANT_LIMITS.maxAvatarBytes) throw new Error(`头像不能超过 ${Math.round(ASSISTANT_LIMITS.maxAvatarBytes / 1024)} KB`);
    if (!this.artifacts) throw new Error("头像存储不可用");
  }

  profileIssue(record: AssistantRecord): string | undefined {
    try {
      this.assertProfile(record.profile);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private invalidReason(record: AssistantRecord): string | undefined {
    try {
      this.assertProfile(record.profile);
      if (record.avatar.kind === "image") this.assertAvatar(record.avatar.artifact_uri);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
}
