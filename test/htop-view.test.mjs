import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  HTOP_REFRESH_MS, createHtopView, renderMeters, renderProcessList, renderProcessTable, renderSummary, renderUnreadable,
} from "../public/htop/htop-view.js";
import { parseHtopScreen, plainText } from "../public/htop/htop-model.js";

const SCREENS = Object.fromEntries(await Promise.all(["default-wide", "default-narrow", "graph-led", "io-tab", "help", "text-columns"].map(async (name) =>
  [name, await readFile(new URL(`./fixtures/htop/${name}.ansi`, import.meta.url), "utf8")])));
const parsed = (name) => parseHtopScreen(SCREENS[name]);

// A small DOM, as far as the WBS view touches it.
class FakeElement extends EventTarget {
  constructor(tag, document) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.className = "";
    this.hidden = false;
    this.scrollTop = 0;
    this.ownText = "";
    this.style = { props: new Map(), setProperty(name, value) { this.props.set(name, value); } };
  }
  get dataset() {
    const data = {};
    for (const [name, value] of this.attributes) {
      if (name.startsWith("data-")) data[name.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase())] = value;
    }
    return data;
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/u).includes(name) }; }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  append(...nodes) { for (const node of nodes) { node.parentNode?.removeChild(node); node.parentNode = this; this.children.push(node); } }
  removeChild(node) { this.children = this.children.filter((child) => child !== node); node.parentNode = null; }
  // emptied, a box has nothing to scroll: its scrollTop drops to 0 as a browser's can
  replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.scrollTop = 0; this.append(...nodes); }
  remove() { this.parentNode?.removeChild(this); }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  closest(selector) { for (let at = this; at; at = at.parentNode) if (at.matches(selector)) return at; return null; }
  matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    const attribute = selector.match(/^\[([\w-]+)\]$/u);
    if (attribute) return this.attributes.has(attribute[1]);
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  focus(options) { this.focusOptions = options; this.ownerDocument.activeElement = this; }
  click() { this.dispatchEvent(Object.assign(new Event("click", { bubbles: true }), {})); }
}

function fakeDocument() {
  const document = { activeElement: null, visibilityState: "visible" };
  document.createElement = (tag) => new FakeElement(tag, document);
  return document;
}

// Clicks bubble to the view's root, which listens there.
function press(root, node) {
  const event = new Event("click");
  Object.defineProperty(event, "target", { value: node });
  root.dispatchEvent(event);
}

const all = (node, className) => node.querySelectorAll(`.${className}`);
const texts = (node, className) => all(node, className).map((item) => item.textContent);
const tagged = (node, tag) => node.querySelectorAll(tag);

test("a phone's rows: the command, CPU% and MEM% large, the other columns small", () => {
  const document = fakeDocument();
  const list = renderProcessList(document, parsed("default-wide"));
  const rows = all(list, "htop-row");
  assert.equal(rows.length, 7);
  assert.equal(texts(rows[0], "htop-command")[0], "acme-thumbnailer --queue images");
  assert.deepEqual(texts(rows[0], "htop-figure-value"), ["99.2%", "0.0%"]);
  assert.deepEqual(texts(rows[0], "htop-figure-label"), ["CPU", "MEM"]);
  assert.deepEqual(texts(rows[0], "htop-detail-title"), ["PID", "USER", "PRI", "NI", "VIRT", "RES", "SHR", "S", "TIME+"]);
  assert.equal(texts(rows[0], "htop-detail-value")[0], "3799675");
  // a pane too narrow for the command: the row goes by its PID; no CPU% on screen, no figure
  const narrow = renderProcessList(document, parsed("default-narrow"));
  assert.equal(texts(narrow, "htop-command")[0], "PID 3799558");
  assert.equal(all(narrow, "htop-figure").length, 0);
  // the I/O tab has neither CPU% nor MEM%
  assert.equal(all(renderProcessList(document, parsed("io-tab")), "htop-figure").length, 0);
});

test("a phone's cards: only the meters htop showed in numbers", () => {
  const document = fakeDocument();
  const cards = renderSummary(document, parsed("default-wide").meters);
  assert.deepEqual(all(cards, "htop-card").map((card) => card.getAttribute("data-meter")), ["cpu", "memory", "swap", "load", "tasks", "uptime"]);
  assert.deepEqual(texts(cards, "htop-card-value"), ["68.6%", "13.1G / 46.9G", "13.8G / 32.0G", "24.55  19.61  23.36", "619", "3 days, 11:42:47"]);
  assert.deepEqual(texts(cards, "htop-card-detail"), ["Average of 16 cores", "1, 5, 15 min", "5097 threads, 10 running"]);
  // a CPU graph and memory LEDs have no numbers: their cards are left out
  const graph = renderSummary(document, parsed("graph-led").meters);
  assert.deepEqual(all(graph, "htop-card").map((card) => card.getAttribute("data-meter")), ["swap", "load", "tasks", "uptime"]);
  // a bar is filled to its share, red past 90%
  const bar = all(cards, "htop-bar")[1];
  assert.equal(bar.className, "htop-bar is-ok");
  assert.equal(all(bar, "htop-bar-fill")[0].style.props.get("--htop-fill"), "27.9%");
});

test("a wide screen: each core's bar, memory and swap, and htop's table in its own columns", () => {
  const document = fakeDocument();
  const screen = parsed("default-wide");
  const meters = renderMeters(document, screen.meters);
  assert.equal(all(all(meters, "htop-cores")[0], "htop-meter").length, 16);
  assert.deepEqual(texts(meters, "htop-meter-label").slice(-2), ["Mem", "Swp"]);
  assert.equal(all(meters, "htop-bar").filter((bar) => bar.className === "htop-bar is-danger").length, 3, "cores past 90%");
  const table = renderProcessTable(document, screen);
  const heads = tagged(table, "th");
  assert.deepEqual(heads.map((th) => th.textContent), ["PID", "USER", "PRI", "NI", "VIRT", "RES", "SHR", "S", "CPU% ▼", "MEM%", "TIME+", "Command"]);
  assert.equal(heads[8].getAttribute("aria-sort"), "descending");
  assert.equal(heads[0].className, "is-number");
  assert.equal(heads[1].className, "");
  const rows = tagged(tagged(table, "tbody")[0], "tr");
  assert.equal(rows.length, 7);
  const cells = tagged(rows[0], "td");
  assert.equal(cells.at(-1).textContent, "acme-thumbnailer --queue images");
  assert.equal(cells.at(-1).getAttribute("title"), "acme-thumbnailer --queue images");
});

test("what the screen says goes in as text, never as markup", async () => {
  const source = await readFile(new URL("../public/htop/htop-view.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/u);
  const screen = parseHtopScreen("    PID USER      CPU% MEM% Command\n      7 root       1.0  0.1 <b>sh</b> -c 'echo <img src=x>'\n");
  const document = fakeDocument();
  const list = renderProcessList(document, screen);
  assert.equal(texts(list, "htop-command")[0], "<b>sh</b> -c 'echo <img src=x>'");
  assert.equal(list.querySelectorAll("b").length, 0);
});

function viewFor({ compact = false, answer = () => ({ output: SCREENS["default-wide"] }) } = {}) {
  const document = fakeDocument();
  const intervals = [];
  const availability = [];
  const asked = [];
  const terminal = [];
  const view = createHtopView({
    paneId: "w1:p1", document, compact: () => compact,
    fetchJson: async (path) => { asked.push(path); return answer(); },
    onAvailability: (value) => availability.push(value),
    onViewInTerminal: () => terminal.push(true),
    timers: { setInterval: (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length - 1; }, clearInterval: (id) => { intervals[id].cleared = true; } },
  });
  return { document, view, intervals, availability, asked, terminal };
}

test("the view reads the pane's screen, draws it for the screen it is on, and reads again only while shown", async () => {
  const { view, intervals, availability, asked } = viewFor();
  assert.equal(view.kind, "htop");
  await view.refresh();
  assert.deepEqual(asked, ["/api/panes/w1%3Ap1/output?lines=200"]);
  assert.deepEqual(availability, [{ available: true }]);
  view.show();
  await view.refresh();
  assert.equal(view.root.getAttribute("data-layout"), "wide");
  assert.equal(all(view.root, "htop-table").length, 1);
  assert.equal(all(view.root, "htop-list").length, 0);
  assert.equal(texts(view.root, "htop-status")[0], "7 processes on htop's screen, sorted by CPU%");
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, HTOP_REFRESH_MS);
  assert.equal(HTOP_REFRESH_MS, 2_000);
  view.hide();
  assert.equal(intervals[0].cleared, true);
  view.destroy();
});

test("a phone's row opens to its whole command, and stays open across reads", async () => {
  const { view } = viewFor({ compact: true });
  view.show();
  await view.refresh();
  const button = () => all(view.root, "htop-row-open").find((row) => row.getAttribute("data-key") === "pid:3799764");
  assert.equal(button().getAttribute("aria-expanded"), "false");
  press(view.root, button());
  assert.equal(button().getAttribute("aria-expanded"), "true");
  assert.equal(button().parentNode.className, "htop-row is-open");
  assert.equal(all(view.root, "htop-row").filter((row) => row.className === "htop-row is-open").length, 1);
  // a later screen draws it open still
  view.relayout();
  await view.refresh();
  assert.equal(button().getAttribute("aria-expanded"), "true");
  press(view.root, button());
  assert.equal(button().getAttribute("aria-expanded"), "false");
});

// text-columns with htop's PID column taken off the screen
function withoutPid(ansi) {
  const lines = plainText(ansi).split("\n");
  const header = lines.findLastIndex((line) => /\bPID\b/u.test(line) && line.includes("Command"));
  const cut = lines[header].indexOf("USER");
  return lines.map((line, index) => (index >= header && !/F1/u.test(line) ? line.slice(cut) : line)).join("\n");
}

test("a redraw keeps the phone's scroll, and gives the open row its focus back without scrolling to it", async () => {
  const { view, document } = viewFor({ compact: true });
  view.show();
  await view.refresh();
  const button = () => all(view.root, "htop-row-open").find((row) => row.getAttribute("data-key") === "pid:3799764");
  button().focus();
  press(view.root, button());
  const [body] = all(view.root, "htop-body");
  body.scrollTop = 480;
  view.relayout();
  await view.refresh();
  assert.equal(body.scrollTop, 480);
  assert.equal(document.activeElement, button());
  assert.deepEqual(button().focusOptions, { preventScroll: true });
});

test("a phone's rows with no PID on screen open one at a time", async () => {
  const screen = parseHtopScreen(withoutPid(SCREENS["text-columns"]));
  assert.equal(screen.ok, true);
  assert.equal(screen.processes.length, 7);
  assert.ok(screen.processes.every((process) => process.pid === null && process.command));
  const { view } = viewFor({ compact: true, answer: () => ({ output: withoutPid(SCREENS["text-columns"]) }) });
  view.show();
  await view.refresh();
  const buttons = () => all(view.root, "htop-row-open");
  assert.equal(new Set(buttons().map((button) => button.getAttribute("data-key"))).size, 7, "each row its own key");
  press(view.root, buttons()[2]);
  assert.deepEqual(buttons().map((button) => button.getAttribute("aria-expanded")),
    ["false", "false", "true", "false", "false", "false", "false"]);
});

test("a phone's row that leaves htop's screen is closed, so a PID used again opens closed", async () => {
  const gone = plainText(SCREENS["default-wide"]).split("\n").filter((line) => !line.includes("3799764")).join("\n");
  let answer = SCREENS["default-wide"];
  const { view } = viewFor({ compact: true, answer: () => ({ output: answer }) });
  view.show();
  await view.refresh();
  const button = () => all(view.root, "htop-row-open").find((row) => row.getAttribute("data-key") === "pid:3799764");
  press(view.root, button());
  assert.equal(button().getAttribute("aria-expanded"), "true");
  answer = gone;
  await view.refresh();
  assert.equal(button(), undefined);
  answer = SCREENS["default-wide"];
  await view.refresh();
  assert.equal(button().getAttribute("aria-expanded"), "false");
});

test("a phone gets the cards and the rows", async () => {
  const { view } = viewFor({ compact: true });
  view.show();
  await view.refresh();
  assert.equal(view.root.getAttribute("data-layout"), "phone");
  assert.equal(all(view.root, "htop-card").length, 6);
  assert.equal(all(view.root, "htop-row").length, 7);
  assert.equal(all(view.root, "htop-table").length, 0);
});

test("a screen that is not htop's list says so and offers the terminal", async () => {
  const { view, terminal, availability } = viewFor({ answer: () => ({ output: SCREENS.help }) });
  view.show();
  await view.refresh();
  assert.deepEqual(availability.at(-1), { available: true }, "the pane is still htop's");
  const [box] = all(view.root, "htop-empty");
  assert.match(box.textContent, /Terminal lens/u);
  const [button] = box.querySelectorAll("button");
  assert.equal(button.getAttribute("data-action"), "terminal");
  press(view.root, button);
  assert.deepEqual(terminal, [true]);
});

test("a read that fails before any screen leaves the lens unavailable; later, what was shown stays", async () => {
  let fail = true;
  const { view, availability } = viewFor({ answer: () => { if (fail) throw new Error("gone"); return { output: SCREENS["default-wide"] }; } });
  await view.refresh();
  assert.deepEqual(availability, [{ available: false, reason: "htop_unreadable" }]);
  fail = false;
  view.show();
  await view.refresh();
  assert.equal(all(view.root, "htop-table").length, 1);
  fail = true;
  await view.refresh();
  assert.equal(all(view.root, "htop-table").length, 1, "the table stays");
  assert.equal(texts(view.root, "htop-status")[0], "Couldn't read htop's screen. Trying again shortly.");
  assert.equal(all(view.root, "htop-status")[0].getAttribute("data-error"), "true");
});

test("the page wires the htop lens like the WBS lens", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [server, worker, page, styles, lens, chat, views, icons, preference, more, grid, attach] = await Promise.all([
    read("../src/http-server.mjs"), read("../public/sw.js"), read("../public/index.html"), read("../public/htop/htop-view.css"),
    read("../public/app/chat-lens.js"), read("../public/chat/chat-view.js"), read("../public/app/pane-views.js"),
    read("../public/app/agent-icons.js"), read("../public/lens-preference.js"), read("../public/app/header-more.js"),
    read("../public/pane-grid.js"), read("../src/pane-attach.mjs"),
  ]);
  for (const path of ["/htop/htop-model.js", "/htop/htop-view.js", "/htop/htop-view.css"]) {
    assert.ok(server.includes(`["${path}", { path: \`\${PUBLIC_DIR}${path}\``), `${path} is served`);
    assert.match(worker, new RegExp(`"${path.replace(/[.]/gu, "\\.")}\\?v=`, "u"), `${path} is in the app shell`);
  }
  assert.match(page, /<link rel="stylesheet" href="\/htop\/htop-view\.css\?v=[^"]+" \/>/u);
  assert.match(page, /<button id="lens-chat"[\s\S]*?<svg class="lens-icon lens-icon-htop"[\s\S]*?<span class="lens-label">Chat<\/span>/u);
  // read only: no composer over htop's view
  assert.match(styles, /body\[data-lens-view="htop"\] \.input-composer \{\s*display: none;/u);
  assert.match(lens, /htop: \(\{ paneId, document: page, onAvailability, onViewInTerminal \}\) => kept\(createHtopView\(/u);
  assert.match(chat, /LENS_NAMES = Object\.freeze\(\{ chat: "Chat", wbs: "WBS", htop: "htop" \}\)/u);
  assert.match(chat, /views\[kind\]\(\{ paneId: id, document, onAvailability, onViewInTerminal \}\)/u);
  assert.match(views, /view === "htop" \? "htop"/u);
  assert.match(icons, /htop: \{ strokes:/u);
  assert.match(preference, /pane\?\.htop === true \? "htop"/u);
  assert.match(more, /\["Show htop", ICONS\.htop\]/u);
  assert.match(grid, /className: "lens-icon lens-icon-htop"/u);
  assert.match(attach, /if \(looks\[index\]\?\.htop\) pane\.htop = true;/u);
});

test("the note over a screen that is not the list has one button: back to the terminal", () => {
  const box = renderUnreadable(fakeDocument());
  assert.equal(box.querySelectorAll("button").length, 1);
});
