import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  defaultPetPosition, derivePetViewState, parsePetPref,
  PET_EDGE_MARGIN, PET_WINDOW_HEIGHT, PET_WINDOW_WIDTH,
  resolvePetPosition, sanitizePetStatus, snapPetPosition,
} from "../src/pet-state.js";
import { renderPetPage } from "../src/pet-page.js";

describe("desktop pet state", () => {
  it("parses preferences safely with defaults enabled", () => {
    assert.deepEqual(parsePetPref(null), { enabled: true, quiet: false, alwaysOnTop: true });
    assert.deepEqual(parsePetPref({ enabled: false, quiet: true, alwaysOnTop: false, x: 100.4, y: 200.6 }), {
      enabled: false, quiet: true, alwaysOnTop: false, x: 100, y: 201,
    });
    assert.deepEqual(parsePetPref({ enabled: "yes", x: Number.NaN }), { enabled: true, quiet: false, alwaysOnTop: true });
  });

  it("sanitizes status snapshot bounds and strings", () => {
    assert.equal(sanitizePetStatus(null), undefined);
    const snap = sanitizePetStatus({
      runningCount: -3,
      waitingCount: 2.9,
      unreadCount: 1200,
      errorCount: 1,
      headline: `  ${"a".repeat(80)}  `,
      targetThreadId: "th-1",
    });
    assert.deepEqual(snap, {
      runningCount: 0,
      waitingCount: 2,
      unreadCount: 999,
      errorCount: 1,
      headline: "a".repeat(60),
      targetThreadId: "th-1",
    });
  });

  it("prioritizes offline > waiting > error > justDone > running > unread > idle", () => {
    const opts = { resolvedTheme: "dark" as const, quiet: false, seq: 1 };
    assert.equal(derivePetViewState({ runningCount: 2, waitingCount: 1, unreadCount: 1, errorCount: 1, restarting: true }, opts).mood, "offline");
    const waiting = derivePetViewState({ runningCount: 2, waitingCount: 1, unreadCount: 1, errorCount: 1, targetTitle: "发布审批" }, opts);
    assert.equal(waiting.mood, "waiting");
    assert.equal(waiting.badgeText, "1");
    assert.equal(waiting.showBubble, true);
    assert.equal(derivePetViewState({ runningCount: 2, waitingCount: 1, unreadCount: 0, errorCount: 0 }, { ...opts, quiet: true }).showBubble, false);
    assert.equal(derivePetViewState({ runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 2 }, opts).mood, "error");
    assert.equal(derivePetViewState({ runningCount: 0, waitingCount: 0, unreadCount: 1, errorCount: 0 }, { ...opts, justDone: true }).bubbleTitle, "任务已完成");
    assert.equal(derivePetViewState({ runningCount: 1, waitingCount: 0, unreadCount: 0, errorCount: 0, headline: "搜索代码引用" }, opts).bubbleDetail, "搜索代码引用");
    assert.equal(derivePetViewState({ runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0 }, opts).showBubble, false);
  });

  it("snaps near screen edges and resets when off-screen", () => {
    const area = { x: 0, y: 0, width: 1440, height: 900 };
    const def = defaultPetPosition(area);
    assert.equal(def.x, 1440 - PET_WINDOW_WIDTH - 24);
    assert.equal(def.y, 900 - PET_WINDOW_HEIGHT - 18);
    assert.deepEqual(snapPetPosition({ x: 20, y: 18 }, area), { x: PET_EDGE_MARGIN, y: PET_EDGE_MARGIN });
    const reset = resolvePetPosition({ enabled: true, quiet: false, alwaysOnTop: true, x: 5000, y: 5000 }, [area], area);
    assert.deepEqual(reset, def);
  });

  it("renders pet HTML with strict CSP and all mood image URLs", () => {
    const html = renderPetPage({
      idleUrl: "data:image/webp;base64,AAA",
      typingUrl: "data:image/webp;base64,BBB",
      waitingUrl: "data:image/webp;base64,CCC",
      doneUrl: "data:image/webp;base64,DDD",
      errorUrl: "data:image/webp;base64,EEE",
      offlineUrl: "data:image/webp;base64,FFF",
    });
    assert.ok(html.includes("default-src 'none'"));
    for (const token of ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"]) {
      assert.ok(html.includes(`data:image/webp;base64,${token}`));
    }
    assert.ok(html.includes("window.tomiaPet"));
  });

  it("renders v2 sprite sheet player with 16-angle look manifest and strict CSP", () => {
    const html = renderPetPage({
      spriteSheet: {
        url: "data:image/webp;base64,SPRITE",
        manifest: {
          spriteVersion: 2,
          image: "pet-spritesheet.webp",
          cellWidth: 192,
          cellHeight: 208,
          columns: 4,
          rows: 10,
          states: {
            idle: { row: 0, frames: 4, durations: [900, 120, 180, 750] },
            running: { row: 1, frames: 4, durations: [160, 160, 180, 160] },
          },
          look: {
            startRow: 6,
            rows: 4,
            angles: 16,
            stepDeg: 22.5,
            deadzonePx: 64,
          },
        },
      },
    });
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes('data-renderer="sprite"'));
    assert.ok(html.includes("data:image/webp;base64,SPRITE"));
    assert.ok(html.includes("background-size:384px 1040px"));
    assert.ok(html.includes("onLookAngleChanged"));
  });
});
