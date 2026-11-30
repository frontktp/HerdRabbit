// Browser check of a Pi selector as a panel card: a Pi pane herdr calls idle
// shows Pi's /thinking selector (a real screen, test/fixtures/pi-panel-screens.mjs).
// In the Chat lens the card sits over the composer with the selector's title,
// its rows and its keys (↑ ↓ Enter Ctrl+S Esc); ↓ sends the key and the card
// follows the row picked; Esc closes the selector and the card goes. Over the
// Terminal lens a banner says Pi has a panel open. Runs against an in-process
// fake herdr; nothing reaches a real herdr or Pi.
// PI_PANEL_SCREENSHOTS=<folder> keeps pictures in both themes.
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { PromptService } from "../src/prompt/service.mjs";
import { waitForLensSwitch } from "./header-controls.mjs";
import { fakePromptHerdr } from "../test/fixtures/claude-prompt.mjs";
import { piIdle, piThinking } from "../test/fixtures/pi-panel-screens.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

// the selector with its next row picked, as Pi draws it after ↓
const strip = (screen) => screen.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
const piThinkingHigh = strip(piThinking).replace("→ ✓ medium", "  ✓ medium").replace("    high ", "→   high ");

const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: [], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    const pty = { options, exited: new Promise((resolve) => { exit = resolve; }), write() {}, resize() {}, pause() {}, resume() {}, kill() { exit(); } };
    setTimeout(() => options.onData("\x1b[?1049hready terminal\r\n$ "), 10);
    return pty;
  },
});

function world() {
  const herdr = fakePromptHerdr({
    panes: [{ pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", label: "Pi", agent: "pi", agent_status: "idle" }],
    outputs: { "w1:p1": piThinking },
  });
  const snapshot = herdr.snapshot;
  herdr.snapshot = async () => ({ ...(await snapshot()), workspaces: [{ workspace_id: "w1", label: "Platform" }], tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Release" }] });
  // the selector follows its keys: ↓ picks the next row, Esc closes it
  const sendKeys = herdr.sendKeys;
  herdr.sendKeys = async (paneId, keys) => {
    await sendKeys(paneId, keys);
    if (keys.includes("down")) herdr.outputs[paneId] = piThinkingHigh;
    if (keys.includes("esc")) herdr.outputs[paneId] = piIdle;
  };
  return herdr;
}

let herdr = world();
// Every call goes to the current world, so each round starts afresh.
const outer = {
  snapshot: () => herdr.snapshot(),
  readPane: (...args) => herdr.readPane(...args),
  sendKeys: (...args) => herdr.sendKeys(...args),
  sendText: (...args) => herdr.sendText(...args),
};
const prompts = new PromptService({ herdr: outer, pollMs: 100, stepDelayMs: 5, lookMs: 20 });
const { server } = createHerdrHttpServer({ herdr: outer, attachments, prompts, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const mobile of [false, true]) {
    herdr = world();
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile, viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    if (!mobile) {
      await page.waitForFunction(() => document.querySelector("#prompt-dock")?.dataset.mode === "banner");
      assert.equal(await page.locator(".prompt-banner-text").textContent(), "Pi has a panel open: Thinking Level");
      await page.locator(".prompt-banner-open").click();
    }
    await page.waitForFunction(() => document.querySelector("#prompt-dock")?.dataset.mode === "card");
    const card = page.locator(".prompt-card.is-panel");
    assert.equal(await card.locator("h2").textContent(), "Thinking Level");
    assert.match(await card.locator(".prompt-card-status").textContent(), /^Pi · .*panel open$/u);
    assert.match(await card.locator(".prompt-panel-screen").textContent(), /→ ✓ medium/u);
    assert.deepEqual(await card.locator(".prompt-panel-key kbd").allTextContents(), ["↑", "↓", "Enter", "Ctrl+S", "Esc"]);
    // every key is on screen, over the composer, inside the card
    const keysBox = await card.locator(".prompt-panel-keys").boundingBox();
    const cardBox = await card.boundingBox();
    const composerBox = await page.locator("#input-form").boundingBox();
    assert.ok(keysBox.y + keysBox.height <= cardBox.y + cardBox.height + 1, "the keys are not cut off");
    assert.ok(cardBox.y + cardBox.height <= composerBox.y + 1, "the card sits above the composer");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no sideways page scroll");
    assert.equal(await page.locator("#terminal-input").getAttribute("placeholder"), "Typing goes to the open panel");
    if (process.env.PI_PANEL_SCREENSHOTS) {
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await page.screenshot({ path: join(process.env.PI_PANEL_SCREENSHOTS, `pi-panel-${mobile ? "phone" : "desktop"}-${theme}.png`) });
      }
    }
    // ↓ goes, and the card follows the row picked
    await card.locator(".prompt-panel-key", { hasText: "↓" }).click();
    await page.waitForFunction(() => /→ {3}high/u.test(document.querySelector(".prompt-card.is-panel .prompt-panel-screen")?.textContent ?? ""));
    assert.equal(await page.locator(".prompt-card-error").count(), 0);
    // Esc closes the selector, and the card goes
    await page.locator(".prompt-card.is-panel .prompt-panel-key", { hasText: "Esc" }).click();
    await page.waitForFunction(() => document.querySelector("#prompt-dock")?.dataset.mode === "hidden");
    assert.deepEqual(herdr.sent.map((item) => item.keys.join("+")), ["down", "esc"]);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`pi panel card ok (${mobile ? "phone" : "desktop"})`);
  }
} finally {
  await browser.close();
  prompts.stop?.();
  server.close();
}
process.exit(0);
