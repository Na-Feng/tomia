import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConnectionActivityStore } from "../src/connection-activity.js";
import { renderWorkspacePage } from "../src/workspace-page.js";
import type { WindowConnectionMeta } from "../src/types.js";

const local: WindowConnectionMeta = { id: "local", name: "本机", kind: "local" };
const remote: WindowConnectionMeta = { id: "lan-1", name: "远端 Mac", kind: "lan" };

describe("multi-connection activity aggregation", () => {
  it("aggregates status across local and remote connections and prioritizes waiting", () => {
    const store = new ConnectionActivityStore();
    store.report(1, local, { runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 0, targetThreadId: "t-local" });
    store.report(2, remote, { runningCount: 2, waitingCount: 1, unreadCount: 1, errorCount: 0, targetThreadId: "t-remote" });
    const agg = store.aggregate(1000);
    assert.equal(agg.status.runningCount, 3);
    assert.equal(agg.status.waitingCount, 1);
    assert.equal(agg.status.unreadCount, 1);
    assert.equal(agg.selected?.meta.id, "lan-1");
    assert.equal(agg.selected?.sourceId, 2);
    assert.equal(agg.selected?.status.targetThreadId, "t-remote");
  });

  it("deduplicates status by connection id when the same connection is opened in two windows", () => {
    const store = new ConnectionActivityStore();
    store.report(1, local, { runningCount: 2, waitingCount: 0, unreadCount: 1, errorCount: 0 });
    store.report(2, local, { runningCount: 2, waitingCount: 0, unreadCount: 1, errorCount: 0 });
    store.report(3, remote, { runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 0 });
    const agg = store.aggregate(1000);
    assert.equal(agg.status.runningCount, 3);
    assert.equal(agg.status.unreadCount, 1);
  });

  it("marks justDone on running -> idle transition and expires it via nextExpiry", () => {
    const store = new ConnectionActivityStore();
    store.report(2, remote, { runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 0 }, 1000);
    store.report(2, remote, { runningCount: 0, waitingCount: 0, unreadCount: 1, errorCount: 0, targetThreadId: "t-9" }, 2000);
    assert.equal(store.aggregate(2500).selected?.justDone, true);
    assert.equal(store.aggregate(2500).selected?.status.targetThreadId, "t-9");
    const expiry = store.nextExpiry(2500);
    assert.ok(expiry !== undefined && expiry > 2500);
    assert.equal(store.aggregate(expiry + 1).selected?.justDone, false);
  });

  it("cleans up removed sources and tracks badges", () => {
    const store = new ConnectionActivityStore();
    store.report(1, local, { runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0 });
    store.report(2, remote, { runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 0 });
    store.setBadge(2, remote, 4);
    assert.equal(store.aggregate().badge, 4);
    store.remove(2);
    assert.equal(store.aggregate().badge, 0);
    assert.equal(store.aggregate().status.runningCount, 0);
    assert.equal(store.aggregate().selected?.meta.id, "local");
  });
});

describe("workspace tab bar page", () => {
  it("renders strict CSP and binds tomiaWorkspace bridge", () => {
    const html = renderWorkspacePage("darwin");
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes("script-src 'sha256-"));
    assert.ok(html.includes("window.tomiaWorkspace") || html.includes("tomiaWorkspace"));
    assert.ok(html.includes("body.mac"));
  });
});
