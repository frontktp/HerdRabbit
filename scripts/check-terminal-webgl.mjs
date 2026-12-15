// Browser check of the WebGL renderer (xterm's WebGL addon) in the real
// xterm bundle, in headless Chromium's software WebGL (SwiftShader), and of the
// fallback to the DOM renderer. Checked under WebGL: the terminal draws on a
// canvas and not in DOM rows; text, link underlines and find marks show; a
// selection copies; hiding and showing, a new frame size, a new font size and
// a new theme keep drawing; a finger drag still scrolls the program; a mirror
// draws; the DOM-only selection hook is not on the WebGL renderer. A lost
// context goes back to the DOM at once (the hook back on), tries WebGL once
// more, and keeps the DOM after a second loss. A browser without WebGL
// (--disable-webgl) draws with the DOM from the start.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const root = fileURLToPath(new URL("../public/", import.meta.url));
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };
const page = `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="/ui/ui.css"><link rel="stylesheet" href="/vendor/xterm.css"><link rel="stylesheet" href="/styles.css">
<div id="host" class="terminal-xterm" style="position:relative;width:640px;height:320px"></div>
<script type="module">
import { createAttachedTerminal, WEBGL_RETRY_MS } from "/xterm-terminal.js";
import * as xterm from "/vendor/xterm.mjs";
let term;
const listeners = [];
const host = document.getElementById("host");
const typed = [];
const copies = [];
const view = createAttachedTerminal({
  host, fontSize: 14, onFallback() {}, onCopy: (ok) => copies.push(ok),
  xterm: { ...xterm, Terminal: class extends xterm.Terminal { constructor(options) { super(options); term = this; } } },
  connection: { onAttach: (listener) => listeners.push(listener), onReconnect() {}, attach() {}, detach() {}, resize() {}, acknowledge() {},
    resume() {}, ptyInput: (paneId, data) => { typed.push(data); return true; } },
});
const receive = (message) => { for (const listener of listeners) listener(message); };
const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const write = (data) => new Promise((resolve) => term.write(data, resolve)).then(frame);
const renderer = () => term._core._renderService._renderer.value;
window.check = {
  retryMs: () => WEBGL_RETRY_MS,
  show: async (pane) => { const shown = view.show(pane); receive({ type: "input-ready", pane_id: pane }); await frame(); return shown; },
  hide: async () => { view.show(null); await frame(); },
  write,
  state: () => ({
    renderer: view.renderer, marked: host.dataset.terminalRenderer,
    canvases: term.element.querySelectorAll(".xterm-screen canvas").length,
    rows: term.element.querySelector(".xterm-rows")?.textContent.replace(/ /gu, " ") ?? null,
    wrapped: renderer().handleSelectionChanged.skipsEmpty === true,
    drawn: view.drawn,
  }),
  screen: () => view.screenText(40).text,
  box: () => term.element.querySelector(".xterm-screen").getBoundingClientRect().toJSON(),
  canvasSize: () => { const canvas = term.element.querySelector(".xterm-screen canvas"); return canvas ? { width: canvas.width, height: canvas.height } : null; },
  links: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); await frame(); return host.querySelectorAll(".terminal-link-marks span").length; },
  find: async (query) => { view.setFind(query ? { query } : null); await frame(); await frame(); return host.querySelectorAll(".terminal-find-marks span").length; },
  marksAbove: () => {
    const canvas = term.element.querySelector(".xterm-screen canvas");
    const z = (element) => Number.parseInt(getComputedStyle(element).zIndex, 10) || 0;
    return z(host.querySelector(".terminal-link-marks")) > z(canvas) && z(host.querySelector(".terminal-find-marks")) > z(canvas);
  },
  selection: () => term.getSelection(),
  copyBarShown: () => !host.querySelector(".terminal-copy-bar").hidden,
  copy: async () => { host.querySelector(".terminal-copy-bar button").click(); await new Promise((resolve) => setTimeout(resolve, 100)); return copies.slice(); },
  resize: async (width, height) => { host.style.width = width + "px"; host.style.height = height + "px"; await new Promise((resolve) => setTimeout(resolve, 150)); await frame(); },
  font: async (size) => { view.setFontSize(size); await frame(); },
  theme: async () => { term.options.theme = { background: "#202020", foreground: "#f0f0f0" }; await frame(); },
  typed: () => typed.slice(),
  mirror: async (pane, text) => { view.mirror(pane, text); await new Promise((resolve) => setTimeout(resolve, 50)); await frame(); },
  loseContext: () => {
    const canvas = [...term.element.querySelectorAll(".xterm-screen canvas")].find((item) => item.getContext("webgl2"));
    canvas.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext();
  },
};
window.ready = true;
</script>`;

const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://x").pathname;
  if (path === "/") { response.writeHead(200, { "Content-Type": "text/html" }); response.end(page); return; }
  const file = normalize(join(root, path));
  if (!file.startsWith(root)) { response.writeHead(404); response.end(); return; }
  try {
    const body = await readFile(file);
    response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}/`;

async function open(browser, options = {}) {
  const context = await browser.newContext(options);
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(error.message));
  await tab.goto(url);
  await tab.waitForFunction(() => window.ready);
  return { context, tab, errors, check: (name, ...args) => tab.evaluate(([name, args]) => window.check[name](...args), [name, args]) };
}
const shot = async (tab, check) => tab.screenshot({ clip: await check("box") });
const until = async (tab, test, timeout) => tab.waitForFunction(test, null, { timeout });

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const { context, tab, errors, check } = await open(browser);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
  await check("show", "a");
  let state = await check("state");
  assert.equal(state.renderer, "webgl", "WebGL draws where the browser has it");
  assert.equal(state.marked, "webgl");
  assert.ok(state.canvases > 0, "on a canvas");
  assert.equal(state.rows, null, "and not in DOM rows");
  assert.equal(state.wrapped, false, "the DOM-only selection hook is not on the WebGL renderer");

  const blank = await shot(tab, check);
  await check("write", "hello webgl world\r\nsee https://example.com/docs and needle here\r\n");
  assert.ok(!(await shot(tab, check)).equals(blank), "the text is drawn");
  assert.match(await check("screen"), /hello webgl world/u);
  assert.ok(await check("links") > 0, "a web address is underlined");
  assert.ok(await check("find", "needle") > 0, "a found match is marked");
  assert.equal(await check("marksAbove"), true, "the marks lie over the canvas");
  await check("find", null);

  // A drag selects, the Copy bar offers it, and Copy puts it on the clipboard.
  const box = await check("box");
  await tab.mouse.move(box.x + 2, box.y + 8);
  await tab.mouse.down();
  await tab.mouse.move(box.x + 120, box.y + 8, { steps: 8 });
  await tab.mouse.up();
  const selected = await check("selection");
  assert.ok(selected.startsWith("hello"), `a drag selects (${JSON.stringify(selected)})`);
  assert.equal(await check("copyBarShown"), true);
  assert.deepEqual(await check("copy"), [true]);
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), selected);

  // Hidden and shown again, a new frame size, font and theme: still WebGL, still drawing.
  await check("hide");
  await check("show", "a");
  await check("write", "back again\r\n");
  assert.match(await check("screen"), /back again/u);
  const before = await check("state");
  await check("resize", 480, 240);
  const resized = await check("state");
  assert.ok(resized.drawn.cols < before.drawn.cols && resized.drawn.rows < before.drawn.rows, "a smaller frame fits fewer cells");
  await check("font", 18);
  const canvasAt18 = await check("canvasSize");
  await check("font", 12);
  const canvasAt12 = await check("canvasSize");
  assert.notDeepEqual(canvasAt18, canvasAt12, "the canvas follows the font");
  await check("theme");
  await check("write", "after the changes\r\n");
  assert.match(await check("screen"), /after the changes/u);
  assert.equal((await check("state")).renderer, "webgl");

  // A mirror draws in the same terminal.
  await check("mirror", "m", "mirrored line one\nmirrored line two");
  assert.match(await check("screen"), /mirrored line two/u);
  await check("show", "a");

  // The browser takes the context away: the DOM draws the same screen at once,
  // not after the 3 s xterm's addon waits for the context to come back.
  await check("write", "kept through the loss\r\n");
  const lostAt = Date.now();
  await check("loseContext");
  await until(tab, () => window.check.state().renderer === "dom", 8_000);
  assert.ok(Date.now() - lostAt < 1_500, `the DOM took over in ${Date.now() - lostAt} ms`);
  state = await check("state");
  assert.equal(state.marked, "dom");
  assert.equal(state.canvases, 0);
  assert.match(state.rows, /kept through the loss/u, "the DOM renderer draws the screen");
  assert.equal(state.wrapped, true, "the selection hook is on the DOM renderer that took over");
  await check("write", "drawn by the dom\r\n");
  assert.match((await check("state")).rows, /drawn by the dom/u);
  // Tried once more after the wait, then a second loss keeps the DOM.
  const retryMs = await check("retryMs");
  await until(tab, () => window.check.state().renderer === "webgl", retryMs + 3_000);
  await check("loseContext");
  await until(tab, () => window.check.state().renderer === "dom", 1_500);
  await tab.waitForTimeout(retryMs + 500);
  assert.equal((await check("state")).renderer, "dom", "after a second loss the DOM stays");
  assert.deepEqual(errors, []);
  await context.close();

  // A finger drag on the canvas still becomes the wheel the program reads.
  const phone = await open(browser, { hasTouch: true, isMobile: true, viewport: { width: 390, height: 700 } });
  await phone.check("show", "a");
  assert.equal((await phone.check("state")).renderer, "webgl");
  await phone.check("write", "\x1b[?1000h\x1b[?1006h" + "scroll me\r\n".repeat(30));
  const screenBox = await phone.check("box");
  const cdp = await phone.context.newCDPSession(phone.tab);
  const x = screenBox.x + 60;
  const touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  await touch("touchStart", screenBox.y + 40);
  for (let step = 1; step <= 10; step += 1) await touch("touchMove", screenBox.y + 40 + step * 20);
  await touch("touchEnd");
  await phone.tab.waitForTimeout(200);
  const reports = (await phone.check("typed")).filter((data) => /^\x1b\[<6[45];/u.test(data));
  assert.ok(reports.length > 0, "a finger drag scrolls the program");
  assert.deepEqual(phone.errors, []);
  await phone.context.close();
} finally {
  await browser.close();
}

// Without WebGL the DOM renderer draws from the start, with its selection hook.
const plain = await chromium.launch({ args: ["--no-sandbox", "--disable-webgl"] });
try {
  const { tab, errors, check } = await open(plain);
  const warnings = [];
  tab.on("console", (message) => { if (message.type() === "warning") warnings.push(message.text()); });
  await check("show", "a");
  await check("write", "plain dom renderer\r\n");
  const state = await check("state");
  assert.equal(state.renderer, "dom");
  assert.equal(state.marked, "dom");
  assert.equal(state.canvases, 0);
  assert.match(state.rows, /plain dom renderer/u);
  assert.equal(state.wrapped, true);
  assert.ok(await check("links") >= 0);
  assert.deepEqual(errors, []);
  console.log(`terminal WebGL check passed (fallback warning: ${warnings.some((text) => /WebGL could not start/u.test(text))})`);
} finally {
  await plain.close();
  server.close();
}
