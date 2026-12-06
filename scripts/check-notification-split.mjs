// Browser check of a notification's pane kept in a view split, against an
// in-process fake herdr. A notification opens its pane as the sidebar's row
// does: in the split the pane is a tile of, on screen, whether this window
// had that split open, had left it for a pane alone, or (a window the
// notification opened) had none open; a pane in no split opens alone.
// On a phone the split shows as its tabs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const scope = { server_id: "local", herdr_session_id: "hs_x" };
// Two projects of nine one-pane sessions each: wN:pI in tab wN:tI.
const herdrState = { workspaces: [], tabs: [], panes: [] };
for (const [workspaceId, label] of [["w1", "Platform"], ["w2", "Docs"]]) {
  herdrState.workspaces.push({ workspace_id: workspaceId, label, ...scope });
  for (let index = 1; index <= 9; index += 1) {
    herdrState.tabs.push({ tab_id: `${workspaceId}:t${index}`, workspace_id: workspaceId, label: `${label} ${index}`, ...scope });
    herdrState.panes.push({ pane_id: `${workspaceId}:p${index}`, tab_id: `${workspaceId}:t${index}`, workspace_id: workspaceId,
      cwd: `/work/${workspaceId}/${index}`, agent_status: "idle", ...scope });
  }
}
const calls = [];
const herdr = {
  async snapshot() {
    return structuredClone({
      servers: [{ id: "local", name: "workstation", available: true, status: "Connected" }],
      herdr_sessions: [{ session_id: "hs_x", name: "default", running: true, available: true, server_id: "local" }],
      ...herdrState, agents: [],
    });
  },
  async readPane() { return "$ "; },
  async sendText(paneId) { calls.push(["sendText", paneId]); },
  async sendKeys() {},
  async paneLayout(paneId) {
    const tabId = herdrState.panes.find((pane) => pane.pane_id === paneId)?.tab_id;
    return { layout: { area: { x: 0, y: 0, width: 120, height: 40 }, focused_pane_id: paneId, zoomed: false, tab_id: tabId,
      panes: [{ pane_id: paneId, rect: { x: 0, y: 0, width: 120, height: 40 } }] } };
  },
  async movePaneSplit(...args) { calls.push(["movePaneSplit", ...args]); throw new Error("not asked here"); },
  async moveTab(...args) { calls.push(["moveTab", ...args]); },
};
const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {},
    terminalId: `term_${paneId}`, cols: 80, rows: 24 }),
  spawnPty: (options) => {
    const paneId = options.args[2].replace(/^term_/u, "");
    setTimeout(() => options.onData(`pane ${paneId}\r\n$ `), 10);
    return { write() {}, resize() {}, pause() {}, resume() {}, kill() {} };
  },
});
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;


const tileIds = (page) => page.evaluate(() => [...document.querySelectorAll(".pane-grid.is-view:not([hidden]) .pane-grid-cell")]
  .map((node) => node.dataset.paneId).sort());
const tilesAre = async (page, expected, what) => {
  await page.waitForFunction((wanted) => JSON.stringify([...document.querySelectorAll(".pane-grid.is-view:not([hidden]) .pane-grid-cell")]
    .map((node) => node.dataset.paneId).sort()) === JSON.stringify(wanted), [...expected].sort(), { timeout: 5000 }).catch(() => {});
  assert.deepEqual(await tileIds(page), [...expected].sort(), what);
};
const notify = (page, paneId) => page.evaluate((target) => {
  navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
    data: { type: "open-notification-pane", url: `${location.origin}/?pane=${encodeURIComponent(target)}` },
    ports: [new MessageChannel().port2],
  }));
}, paneId);
const selected = (page, paneId) => page.waitForFunction((target) =>
  document.querySelector(`.pane-button[data-pane-id="${target}"]`)?.getAttribute("aria-pressed") === "true", paneId, { timeout: 5000 });
const settle = (page) => page.waitForTimeout(400);
// Split 1 (Platform 1 + Docs 1) and split 2 (Platform 2 + Docs 2), kept by the browser.
const keepSplits = () => {
  if (localStorage.getItem("herdrbridge-view-splits")) return;
  localStorage.setItem("herdrbridge-view-splits", JSON.stringify({ splits: [
    { id: 1, tree: { dir: "right", first: "w1:p1", second: "w2:p1", ratio: 0.5 }, focus: "w1:p1" },
    { id: 2, tree: { dir: "right", first: "w1:p2", second: "w2:p2", ratio: 0.5 }, focus: "w1:p2" },
  ] }));
};

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 1100 }, colorScheme: "dark" });
    await context.addInitScript(keepSplits);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // A window with no split open, as one a notification opens.
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p5")}`);
    await page.locator("#terminal-xterm .xterm").waitFor({ state: "visible" });
    await settle(page);
    assert.deepEqual(await tileIds(page), [], "the window opens on a pane alone");

    // 1. A notification for Docs 1 opens split 1, on Docs 1.
    await notify(page, "w2:p1");
    await tilesAre(page, ["w1:p1", "w2:p1"], "a notification opens the split its pane is a tile of");
    await page.waitForFunction(() => document.querySelector('.pane-grid.is-view .pane-grid-cell[data-pane-id="w2:p1"]')?.classList.contains("is-focused"));

    // 2. Split 1 left for a pane alone: a notification for Platform 1 opens it again.
    await page.locator('.pane-button[data-pane-id="w1:p6"]').click();
    await page.locator("#view-back").waitFor({ state: "visible" });
    await notify(page, "w1:p1");
    await tilesAre(page, ["w1:p1", "w2:p1"], "a notification brings back the split left for a pane alone");

    // 3. A pane of another kept split: that split.
    await notify(page, "w2:p2");
    await tilesAre(page, ["w1:p2", "w2:p2"], "a notification opens the other kept split");

    // 4. A pane in no split opens alone, with Back to split view.
    await notify(page, "w1:p7");
    await selected(page, "w1:p7");
    await settle(page);
    assert.deepEqual(await tileIds(page), [], "a pane in no split opens alone");
    assert.equal(await page.locator("#view-back").isVisible(), true);

    assert.deepEqual(calls, [], "Herdr was asked nothing");
    assert.deepEqual(errors, []);
    await context.close();
  }
  // On a phone, the split shows as its tabs.
  {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.addInitScript(keepSplits);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p5")}`);
    await page.locator("#terminal-xterm .xterm").waitFor({ state: "visible" });
    await settle(page);
    await notify(page, "w2:p1");
    await selected(page, "w2:p1");
    await page.locator("#pane-tabs").waitFor({ state: "visible", timeout: 5000 });
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log("Notification into a view split (no split open, split left, another kept split, pane in none alone, phone tabs): passed");
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
