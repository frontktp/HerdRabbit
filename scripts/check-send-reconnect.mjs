// Browser check of the composer while the terminal socket is slow or gone: a
// message on its way longer than two seconds says "Sending…" on screen, and a
// message sent while the socket reconnects waits for it and is delivered,
// once, instead of failing at once.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const snapshot = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
let delay = 0;
const typed = [];
const { server } = createHerdrHttpServer({
  herdr: {
    async snapshot() { return snapshot; },
    async readPane() { return "ready\n$ "; },
    async sendText(paneId, text) { if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); typed.push(text); },
    async sendKeys() {},
  },
  logger: { info() {}, error() {} },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;

// --disable-webgl: the terminal draws with the DOM renderer, whose rows this
// check reads as text (WebGL draws them on a canvas; check-terminal-webgl.mjs
// covers that renderer).
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-webgl"] });
try {
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // The page's sockets, to close them as a lost network would.
  await page.addInitScript(() => {
    window.sockets = [];
    const Native = window.WebSocket;
    window.WebSocket = class extends Native { constructor(...args) { super(...args); window.sockets.push(this); } };
  });
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
  await page.locator("#terminal-xterm").filter({ hasText: "ready" }).waitFor();
  const feedback = page.locator("#action-feedback");
  const shown = () => feedback.evaluate((node) => { const box = node.getBoundingClientRect(); return box.width > 2 && box.height > 2; });

  // Slow: "Sending…" is only announced at first, then shown.
  delay = 3_000;
  await page.locator("#terminal-input").fill("slow message");
  await page.locator(".send-button").click();
  await page.waitForTimeout(800);
  assert.equal(await feedback.textContent(), "Sending…");
  assert.equal(await shown(), false, "not on screen at first");
  await page.waitForTimeout(1_700);
  assert.equal(await shown(), true, "on screen after two seconds");
  await page.waitForFunction(() => document.querySelector("#action-feedback").textContent === "");
  assert.deepEqual(typed, ["slow message"]);
  delay = 0;

  // Gone: the socket closes and the message sent at that moment waits for the next one.
  await page.evaluate(() => { for (const socket of window.sockets) socket.close(); });
  await page.locator("#terminal-input").fill("during reconnect");
  await page.locator(".send-button").click();
  await page.waitForFunction(() => document.querySelector("#action-feedback").textContent === "", null, { timeout: 6_000 });
  assert.equal(await feedback.getAttribute("data-error"), "false", "no error");
  assert.deepEqual(typed, ["slow message", "during reconnect"], "delivered once");
  assert.deepEqual(errors, []);
  console.log("send while reconnecting check passed");
} finally {
  await browser.close();
  server.close();
}
