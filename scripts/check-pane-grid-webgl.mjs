// Browser check of a Herdr grid of more terminals than a page draws with
// WebGL (headless Chromium's SwiftShader): ten cells, of which
// MAX_WEBGL_TERMINALS draw with WebGL and the rest with the DOM, every one
// showing its pane (read from xterm itself, terminal-probe.mjs). Leaving the
// grid hides its cells, which give their contexts back: the pane shown alone
// draws with WebGL. Back to the grid, the cells take them again.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { MAX_WEBGL_TERMINALS } from "../public/xterm-terminal.js";
import { probeTerminals, terminalHolds } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

// Tab w1:t1: ten panes in two rows of five. Tab w1:t2: one pane.
const ids = Array.from({ length: 10 }, (_, index) => `w1:p${index + 1}`);
const panes = [
  ...ids.map((pane_id) => ({ pane_id, tab_id: "w1:t1", workspace_id: "w1", cwd: `/work/${pane_id.slice(3)}`, agent_status: "idle" })),
  { pane_id: "w1:p20", tab_id: "w1:t2", workspace_id: "w1", cwd: "/work/solo", agent_status: "idle" },
];
const rects = new Map(ids.map((id, index) => [id, { x: (index % 5) * 24, y: Math.floor(index / 5) * 20, width: 24, height: 20 }]));
rects.set("w1:p20", { x: 0, y: 0, width: 120, height: 40 });
const herdr = {
  async snapshot() {
    return {
      workspaces: [{ workspace_id: "w1", label: "Platform" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Ten panes" }, { tab_id: "w1:t2", workspace_id: "w1", label: "Alone" }],
      panes: panes.map((pane) => ({ ...pane })),
      agents: [],
    };
  },
  async readPane() { return "$ "; },
  async sendText() {},
  async sendKeys() {},
  async paneLayout(paneId) {
    const tabId = panes.find((pane) => pane.pane_id === paneId)?.tab_id;
    return { layout: { area: { x: 0, y: 0, width: 120, height: 40 }, focused_pane_id: paneId, zoomed: false, tab_id: tabId,
      panes: panes.filter((pane) => pane.tab_id === tabId).map((pane) => ({ pane_id: pane.pane_id, rect: rects.get(pane.pane_id) })) } };
  },
};
const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => {
    const rect = rects.get(paneId) ?? { width: 80, height: 24 };
    return { command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}`, cols: rect.width, rows: rect.height };
  },
  spawnPty: (options) => {
    const paneId = options.args[2].replace(/^term_/u, "");
    setTimeout(() => options.onData(`\x1b[?1049hpane ${paneId}\r\n$ `), 10);
    return { write() {}, resize() {}, pause() {}, resume() {}, kill() {} };
  },
});
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1600, height: 1000 } });
  await probeTerminals(context);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p20")}`);
  await terminalHolds(page, "#terminal-xterm", "pane w1:p20");
  const renderers = () => page.evaluate(() => {
    const count = (selector) => document.querySelectorAll(selector).length;
    return {
      webgl: count('.pane-grid:not([hidden]) .pane-grid-cell:not([hidden]) [data-terminal-renderer="webgl"]'),
      dom: count('.pane-grid:not([hidden]) .pane-grid-cell:not([hidden]) [data-terminal-renderer="dom"]'),
      hiddenWebgl: count('.pane-grid [data-terminal-renderer="webgl"][hidden]'),
      solo: document.querySelector("#terminal-xterm").dataset.terminalRenderer,
      soloHidden: document.querySelector("#terminal-xterm").hidden,
    };
  });
  await page.waitForFunction(() => document.querySelector("#terminal-xterm").dataset.terminalRenderer === "webgl");

  const openGrid = async () => {
    await page.locator('.split-session-button[data-tab-id="w1:t1"]').click();
    for (const id of ids) await terminalHolds(page, `.pane-grid-cell[data-pane-id="${id}"]`, `pane ${id}`);
    await page.waitForFunction((most) => document.querySelectorAll('.pane-grid:not([hidden]) [data-terminal-renderer="webgl"]').length === most,
      MAX_WEBGL_TERMINALS, { timeout: 10_000 });
  };
  await openGrid();
  let seen = await renderers();
  assert.equal(seen.webgl, MAX_WEBGL_TERMINALS, `${MAX_WEBGL_TERMINALS} cells draw with WebGL`);
  assert.equal(seen.dom, ids.length - MAX_WEBGL_TERMINALS, "the rest with the DOM");
  assert.equal(seen.soloHidden, true);
  assert.equal(seen.solo, "dom", "the pane shown alone, now hidden, gave its context back");

  // Leaving the grid: its cells let their panes go and give their contexts back.
  await page.locator('.pane-button[data-pane-id="w1:p20"]').click();
  await terminalHolds(page, "#terminal-xterm", "pane w1:p20");
  await page.waitForFunction(() => document.querySelector("#terminal-xterm").dataset.terminalRenderer === "webgl", null, { timeout: 10_000 });
  seen = await renderers();
  assert.equal(seen.hiddenWebgl, 0, "no hidden cell holds a context");
  assert.equal(await page.locator('.pane-grid [data-terminal-renderer="webgl"]').count(), 0);

  // Back to the grid: the cells take them again, as many as before.
  await openGrid();
  seen = await renderers();
  assert.equal(seen.webgl, MAX_WEBGL_TERMINALS);
  assert.equal(seen.solo, "dom");
  assert.deepEqual(errors, []);
  console.log(`pane grid WebGL check passed (${seen.webgl} WebGL cells, ${seen.dom} DOM cells)`);
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
}
