// Browser check of how the real xterm redraws a selection under streaming
// output. xterm 5.5 asks its renderer to redraw the selection on every
// scrolled line, and the DOM renderer then rebuilds every row even when
// nothing is selected; the page lets a change from no selection to no
// selection go (skipEmptySelectionRedraws in xterm-terminal.js). Checked: the
// renderer is wrapped, output scrolling with nothing selected rebuilds the
// rows about once per frame instead of once per line, and a selection still
// shows, follows the output and goes away when typing clears it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const root = fileURLToPath(new URL("../public/", import.meta.url));
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };
const page = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/vendor/xterm.css">
<div id="host" style="width:640px;height:320px"></div>
<script type="module">
import { createAttachedTerminal } from "/xterm-terminal.js";
import * as xterm from "/vendor/xterm.mjs";
let term;
const listeners = [];
const view = createAttachedTerminal({
  host: document.getElementById("host"), fontSize: 14, onFallback() {},
  xterm: { ...xterm, Terminal: class extends xterm.Terminal { constructor(options) { super(options); term = this; } } },
  connection: { onAttach: (listener) => listeners.push(listener), onReconnect() {}, attach() {}, detach() {}, resize() {}, acknowledge() {},
    ptyInput: () => true },
});
view.show("a");
for (const listener of listeners) listener({ type: "input-ready", pane_id: "a" });
const write = (data) => new Promise((resolve) => term.write(data, resolve));
const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
window.check = {
  wrapped: () => term._core._renderService._renderer.value.handleSelectionChanged.skipsEmpty === true,
  rows: () => term.rows,
  draw: () => write("hello selectable world\\r\\nsecond line\\r\\n"),
  // A few lines a frame at the bottom of a scroll region, as an agent's output
  // comes: the rows rebuilt meanwhile are counted (each rebuild replaces a
  // row's cells), and the frames they came in.
  stream: async (frames) => {
    const rows = term.element.querySelector(".xterm-rows");
    let rebuilt = 0;
    const observer = new MutationObserver((records) => { for (const record of records) if (record.target.parentElement === rows) rebuilt += 1; });
    observer.observe(rows, { subtree: true, childList: true });
    for (let index = 0; index < frames; index += 1) {
      await write("\\x1b7\\x1b[3;" + term.rows + "r\\x1b[" + term.rows + ";1H\\r\\nline " + index + "a\\r\\nline " + index + "b\\x1b[r\\x1b8");
      await frame();
    }
    observer.disconnect();
    return rebuilt;
  },
  box: () => term.element.querySelector(".xterm-screen").getBoundingClientRect().toJSON(),
  selection: () => term.getSelection(),
  highlighted: () => term.element.querySelector(".xterm-selection")?.childElementCount ?? -1,
  focus: () => term.focus(),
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
// --disable-webgl: the terminal draws with the DOM renderer, whose rows this
// check reads as text (WebGL draws them on a canvas; check-terminal-webgl.mjs
// covers that renderer).
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-webgl"] });
try {
  const tab = await browser.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(error.message));
  await tab.goto(`http://127.0.0.1:${server.address().port}/`);
  await tab.waitForFunction(() => window.ready);
  assert.equal(await tab.evaluate(() => window.check.wrapped()), true, "the renderer's selection redraw is wrapped");
  await tab.evaluate(() => window.check.draw());
  const rows = await tab.evaluate(() => window.check.rows());

  // A click selects nothing but leaves an empty selection where it landed.
  const clickBox = await tab.evaluate(() => window.check.box());
  await tab.mouse.click(clickBox.x + 30, clickBox.y + 30);
  assert.equal(await tab.evaluate(() => window.check.selection()), "", "a click selects nothing");
  // Output with nothing selected: xterm's own redraw of the scrolled rows, about
  // once a frame, and no second rebuild of every row for the selection (xterm
  // alone draws twice the rows).
  const frames = 30;
  const idle = await tab.evaluate((count) => window.check.stream(count), frames);
  assert.ok(idle <= rows * frames * 1.25, `nothing selected: ${idle} row rebuilds in ${frames} frames (${rows} rows)`);

  // A selection made with the mouse shows.
  await tab.evaluate(() => window.check.draw());
  const box = await tab.evaluate(() => window.check.box());
  const y = box.y + 8;
  await tab.mouse.move(box.x + 2, y);
  await tab.mouse.down();
  await tab.mouse.move(box.x + 120, y, { steps: 8 });
  await tab.mouse.up();
  const selected = await tab.evaluate(() => window.check.selection());
  assert.ok(selected.length > 0, "a drag selects");
  assert.ok(await tab.evaluate(() => window.check.highlighted()) > 0, "the selection is drawn");
  // Output scrolling under a selection still redraws it.
  await tab.evaluate((count) => window.check.stream(count), 3);
  assert.ok(await tab.evaluate(() => window.check.highlighted()) > 0, "the selection is still drawn after output");

  // Typing clears it, and its highlight goes with it.
  await tab.evaluate(() => window.check.focus());
  await tab.keyboard.type("x");
  await tab.waitForTimeout(50);
  assert.equal(await tab.evaluate(() => window.check.selection()), "", "typing clears the selection");
  assert.equal(await tab.evaluate(() => window.check.highlighted()), 0, "the cleared selection is no longer drawn");
  assert.deepEqual(errors, []);
  console.log(`selection redraw check passed (${idle} row rebuilds in ${frames} frames, ${rows} rows)`);
} finally {
  await browser.close();
  server.close();
}
