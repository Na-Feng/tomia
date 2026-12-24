import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeTrayPopoverBounds, renderTrayPopoverPage, TRAY_POPOVER_WIDTH } from "../src/tray-page.js";

test("computeTrayPopoverBounds anchors below macOS menu bar and clamps to work area", () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const centered = computeTrayPopoverBounds({ x: 1100, y: 0, width: 24, height: 24 }, workArea, { width: TRAY_POPOVER_WIDTH, height: 340 }, "darwin");
  assert.equal(centered.x, 1100 + 12 - TRAY_POPOVER_WIDTH / 2);
  assert.equal(centered.y, 33);
  assert.equal(centered.width, TRAY_POPOVER_WIDTH);
  assert.equal(centered.height, 340);

  const rightEdge = computeTrayPopoverBounds({ x: 1410, y: 0, width: 24, height: 24 }, workArea, { width: TRAY_POPOVER_WIDTH, height: 340 }, "darwin");
  assert.equal(rightEdge.x, 1440 - TRAY_POPOVER_WIDTH - 8);
  assert.equal(rightEdge.y, 33);
});

test("computeTrayPopoverBounds anchors above bottom Windows taskbar and handles zero tray bounds", () => {
  const workArea = { x: 1920, y: 0, width: 1920, height: 1040 };
  const winBounds = computeTrayPopoverBounds({ x: 3720, y: 1040, width: 28, height: 40 }, workArea, { width: TRAY_POPOVER_WIDTH, height: 360 }, "win32");
  assert.equal(winBounds.x, 1920 + 1920 - TRAY_POPOVER_WIDTH - 8);
  assert.equal(winBounds.y, 1040 - 360 - 8);

  const fallback = computeTrayPopoverBounds({ x: 0, y: 0, width: 0, height: 0 }, workArea, { width: TRAY_POPOVER_WIDTH, height: 360 }, "linux");
  assert.equal(fallback.x, 1920 + 1920 - TRAY_POPOVER_WIDTH - 8);
  assert.equal(fallback.y, 1040 - 360 - 8);
});

test("renderTrayPopoverPage enforces strict SHA-256 CSP and includes redesigned minimalist controls", () => {
  const html = renderTrayPopoverPage();
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(styleMatch?.[1]);
  assert.ok(scriptMatch?.[1]);

  const expectedStyleHash = createHash("sha256").update(styleMatch[1], "utf8").digest("base64");
  const expectedScriptHash = createHash("sha256").update(scriptMatch[1], "utf8").digest("base64");
  assert.ok(html.includes(`style-src 'sha256-${expectedStyleHash}'`));
  assert.ok(html.includes(`script-src 'sha256-${expectedScriptHash}'`));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes("img-src 'none'"));
  assert.ok(html.includes("工作区连接"));
  assert.ok(html.includes("连接远程工作区"));
  assert.ok(html.includes("远程与连接"));
  assert.ok(html.includes("重启引擎"));
  assert.ok(html.includes("确认重启？"));
  assert.ok(html.includes("退出"));
  assert.ok(html.includes("ArrowDown"));
  assert.equal(html.includes("else if (document.activeElement === document.body) {\n    const first = list.querySelector('.conn-item');"), false);
  assert.ok(html.includes('data-theme="dark"'));
  assert.ok(html.includes("prefers-color-scheme:dark"));
  assert.ok(html.includes("state.resolvedTheme"));
  assert.equal(html.includes('<body data-vibrancy="true"'), false);

  const withVibrancy = renderTrayPopoverPage({ vibrancy: true });
  assert.ok(withVibrancy.includes('<body data-vibrancy="true"'));
});
