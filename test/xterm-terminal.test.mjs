import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// Only as much of a browser as the module touches.
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
// Frames never come: the link underlines are not drawn here.
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
const { createAttachedTerminal, mirrorFrame, disposeTerminal, createScanScheduler, skipEmptySelectionRedraws,
  WEBGL_RETRY_MS, MAX_WEBGL_TERMINALS } = await import("../public/xterm-terminal.js");

// xterm stand-ins: writes wait until the test lets them finish, as xterm's do.
class Terminal {
  constructor(options) {
    this.options = options;
    this.cols = 80;
    this.rows = 24;
    this.written = [];
    this.pending = [];
    this.resets = 0;
    this.unicode = { register() {}, activeVersion: "" };
    this.listeners = { data: [], resize: [] };
    this.screen = [];
    this.buffer = { active: { viewportY: 0, baseY: 0, getLine: (y) => (this.screen[y] === undefined ? undefined : { translateToString: (trim) => (trim ? this.screen[y].trimEnd() : this.screen[y]) }) } };
    // The private hook the page overrides, as xterm 5.5 has it.
    const coreService = { inputs: [], triggerDataEvent(data, wasUserInput) { this.inputs.push([data, wasUserInput]); } };
    this._core = {
      _selectionService: { shouldForceSelection: (event) => event.shiftKey },
      viewport: {},
      coreService,
      coreMouseService: { triggerMouseEvent: () => { coreService.triggerDataEvent("\x1b[<35;1;1M", true); return true; } },
    };
    this.element = {
      querySelector: () => ({
        offsetHeight: 480, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 480 }),
        ownerDocument: { createElement: () => ({ append() {}, replaceChildren() {} }) }, append() {},
        querySelectorAll: () => [],
      }),
      dispatchEvent: () => true,
      addEventListener: (type, listener) => { if (type === "webglcontextlost") this.contextLostListeners = [...(this.contextLostListeners ?? []), listener]; },
    };
  }
  loadAddon(addon) { addon.activate?.(this); addon.term = this; }
  open() {}
  dispose() { this.disposed = true; }
  registerLinkProvider() {}
  attachCustomKeyEventHandler() {}
  attachCustomWheelEventHandler(handler) { this.wheelHandler = handler; }
  onSelectionChange(listener) { this.selectionListeners = [...(this.selectionListeners ?? []), listener]; }
  select(col, row, length) { this.selection = "x".repeat(length); for (const listener of this.selectionListeners ?? []) listener(); }
  getSelection() { return this.selection ?? ""; }
  clearSelection() { this.selection = ""; for (const listener of this.selectionListeners ?? []) listener(); }
  onData(listener) { this.listeners.data.push(listener); }
  onBinary() {}
  onResize(listener) { this.listeners.resize.push(listener); }
  onScroll(listener) { this.scrollListeners = [...(this.scrollListeners ?? []), listener]; }
  scrollTo(viewportY, baseY = this.buffer.active.baseY) {
    this.buffer.active = { ...this.buffer.active, viewportY, baseY };
    for (const listener of this.scrollListeners ?? []) listener(viewportY);
  }
  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    for (const listener of this.listeners.resize) listener({ cols, rows });
  }
  onRender() {}
  reset() { this.resets += 1; }
  write(data, done = () => {}) { if (data === "\x1bc") this.resets += 1; this.written.push(data); this.pending.push(done); }
  finishWrites() { for (const done of this.pending.splice(0)) done(); }
  type(data) { for (const listener of this.listeners.data) listener(data); }
  hasSelection() { return Boolean(this.selection); }
}
class FitAddon {
  proposeDimensions() { return { cols: 100, rows: 30 }; }
  fit() { this.term.resize(100, 30); }
}
class UnicodeGraphemesAddon {
  activate(terminal) { terminal.unicode.register({ version: "15-graphemes", wcwidth: () => 1, charProperties: () => 0 }); }
}
class WebLinksAddon {}

function setup({ xtermExtra = {}, ...options } = {}) {
  const sent = [];
  const listeners = { attach: [], reconnect: [] };
  const connection = {
    onAttach: (listener) => listeners.attach.push(listener),
    onReconnect: (listener) => listeners.reconnect.push(listener),
    attach: (paneId, size) => sent.push(["attach", paneId, size]),
    detach: (paneId) => sent.push(["detach", paneId]),
    online: true,
    ptyInput(paneId, data) { if (!this.online) return false; sent.push(["input", paneId, data]); return true; },
    resize: (paneId, cols, rows) => sent.push(["resize", paneId, cols, rows]),
    acknowledge: (paneId, streamId, offset) => sent.push(["ack", paneId, streamId, offset]),
    takeOver: (paneId) => sent.push(["take-over", paneId]),
    resume: () => sent.push(["resume"]),
  };
  const classes = new Set();
  const element = () => {
    const children = [];
    const listeners = {};
    return {
      hidden: false, children, listeners, style: {}, dataset: {}, setAttribute() {},
      append: (...items) => children.push(...items),
      contains: (item) => children.includes(item),
      addEventListener: (type, listener) => { listeners[type] = listener; },
      click() { listeners.click?.(); },
    };
  };
  const body = element();
  const ownerDocument = {
    createElement: (tag) => Object.assign(element(), tag === "textarea" ? { select() { this.selected = true; }, remove() { this.removed = true; } } : {}),
    body,
    execCommand: (command) => { ownerDocument.executed.push(command); return ownerDocument.copyWorks; },
    executed: [],
    copyWorks: true,
    hidden: false,
    visibilityListeners: new Set(),
    addEventListener(type, listener) { if (type === "visibilitychange") this.visibilityListeners.add(listener); },
    removeEventListener(type, listener) { if (type === "visibilitychange") this.visibilityListeners.delete(listener); },
    setHidden(hidden) { this.hidden = hidden; for (const listener of [...this.visibilityListeners]) listener(); },
  };
  const host = {
    ...element(), ownerDocument,
    hidden: true, clientWidth: 800, clientHeight: 400,
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), remove: (name) => classes.delete(name) },
  };
  const fallbacks = [];
  const problems = [];
  const states = [];
  const retries = [];
  const copies = [];
  let term;
  const view = createAttachedTerminal({
    host, connection, fontSize: 12,
    xterm: { Terminal: class extends Terminal { constructor(options) { super(options); term = this; } }, FitAddon, UnicodeGraphemesAddon, WebLinksAddon, ...xtermExtra },
    onFallback: (paneId, problem) => { fallbacks.push(paneId); problems.push(problem); },
    onStateChange: (state) => states.push(state),
    onRetry: (paneId) => retries.push(paneId),
    onCopy: (ok) => copies.push(ok),
    ...options,
  });
  const receive = (message) => { for (const listener of listeners.attach) listener(message); };
  const reconnect = () => { for (const listener of listeners.reconnect) listener(); };
  return { view, sent, host, body, ownerDocument, classes, fallbacks, problems, states, retries, copies, receive, reconnect, connection, term: () => term };
}

test("shows a pane at the frame's size, writes only its stream, and acknowledges once xterm has drawn it", () => {
  const { view, sent, host, receive, term } = setup();
  assert.equal(view.show("a"), true);
  assert.equal(host.hidden, false);
  assert.deepEqual(sent.at(-1), ["attach", "a", { cols: 100, rows: 30 }]);
  receive({ type: "pty-data", pane_id: "a", data: "screen", flow: { stream_id: "s", offset: 6 } });
  receive({ type: "pty-data", pane_id: "b", data: "another pane" });
  assert.deepEqual(term().written, ["\x1bc", "screen"], "a clean screen, then the pane's stream only");
  assert.ok(!sent.some(([kind]) => kind === "ack"), "not before it is drawn");
  term().finishWrites();
  assert.deepEqual(sent.at(-1), ["ack", "a", "s", 6]);
});

test("typing waits for the attach, a held pane does not take it, and a lost keystroke is reported", () => {
  const { view, sent, receive, states, term } = setup();
  view.show("a");
  term().type("early");
  assert.equal(states.at(-1)?.dropped, true, "typing before the attach is ready is said to be lost");
  receive({ type: "input-ready", pane_id: "a" });
  term().type("ls\r");
  receive({ type: "attach-held", pane_id: "a" });
  term().type("while held");
  assert.deepEqual(sent.filter(([kind]) => kind === "input"), [["input", "a", "ls\r"]]);
  view.takeOver();
  assert.deepEqual(sent.at(-1), ["take-over", "a"]);
  receive({ type: "pty-input-dropped", pane_id: "a" });
  assert.equal(states.at(-1).dropped, true);
});

test("switching panes leaves the old one, and its late messages draw nothing", () => {
  const { view, sent, receive, term } = setup();
  view.show("a");
  view.show("b");
  assert.deepEqual(sent.slice(-2), [["detach", "a"], ["attach", "b", { cols: 100, rows: 30 }]]);
  receive({ type: "pty-data", pane_id: "a", data: "stale" });
  assert.ok(!term().written.includes("stale"));
  assert.equal(view.show("b"), true);
  assert.deepEqual(sent.at(-1), ["resume"], "showing the same pane again reconnects a paused socket");
});

test("a new socket starts the pane from a clean screen", () => {
  const { view, sent, reconnect, term } = setup();
  view.show("a");
  const resets = term().resets;
  reconnect();
  assert.equal(term().resets, resets + 1);
  assert.deepEqual(sent.at(-1), ["attach", "a", { cols: 100, rows: 30 }]);
});

test("a pane that cannot attach falls back, for good only when it never can", async () => {
  const { view, receive, fallbacks } = setup();
  view.show("remote");
  receive({ type: "attach-unavailable", pane_id: "remote", code: "attach_unsupported" });
  assert.deepEqual(fallbacks, ["remote"]);
  assert.equal(view.show("remote"), false);

  const realNow = Date.now;
  try {
    view.show("busy");
    receive({ type: "attach-unavailable", pane_id: "busy", code: "busy" });
    assert.equal(view.show("busy"), false, "not again at once");
    const later = realNow() + 6_000;
    Date.now = () => later;
    assert.equal(view.show("busy"), true, "tried again later");
    receive({ type: "pty-exit", pane_id: "busy", code: 0 });
    assert.equal(view.show("busy"), false, "an ended attach is tried again later, too");
    assert.equal(view.show("remote"), false);
  } finally {
    Date.now = realNow;
  }
});

test("a page that does not set the size shows the other page's grid and never asks for that grid as its own", async () => {
  const { view, sent, receive, classes, term } = setup();
  view.show("a");
  receive({ type: "pane-geometry", pane_id: "a", cols: 160, rows: 50, owner: false });
  assert.equal(term().cols, 160);
  assert.ok(classes.has("is-adopted"));
  await sleep(120);
  assert.ok(!sent.some(([kind, , cols]) => kind === "resize" && cols === 160));
  receive({ type: "pane-geometry", pane_id: "a", cols: 100, rows: 30, owner: true });
  assert.ok(!classes.has("is-adopted"));
  assert.equal(term().cols, 100, "once it sets the size, it fits its own frame");
});

test("a terminal never sizes its pane below its least size, and says a new size once its frame keeps still", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, sent, term } = setup({ minCols: 120, minRows: 10, resizeDelay: 250 });
  view.show("a");
  assert.deepEqual(sent.at(-1), ["attach", "a", { cols: 120, rows: 30 }], "the frame's 100 columns are too few: it asks for 120");
  assert.deepEqual([term().cols, term().rows], [120, 30]);
  const resizes = () => sent.filter(([kind]) => kind === "resize");
  context.mock.timers.tick(200);
  term().resize(130, 30);
  context.mock.timers.tick(200);
  term().resize(140, 30);
  context.mock.timers.tick(249);
  assert.deepEqual(resizes(), [], "nothing while the frame keeps changing");
  context.mock.timers.tick(1);
  assert.deepEqual(resizes(), [["resize", "a", 140, 30]], "one size, the last");
});

test("typing while the socket reconnects is reported, and waits for the pane to attach again", () => {
  const { view, sent, receive, reconnect, states, connection, term } = setup();
  view.show("a");
  receive({ type: "input-ready", pane_id: "a" });
  connection.online = false;
  term().type("lost");
  assert.equal(states.at(-1).dropped, true);
  connection.online = true;
  const before = states.length;
  term().type("still waiting");
  assert.ok(!sent.some(([kind]) => kind === "input"), "nothing until the pane is ready again");
  assert.equal(states.at(-1).dropped, true, "and said again");
  assert.ok(states.length > before);
  reconnect();
  receive({ type: "input-ready", pane_id: "a" });
  term().type("ok");
  assert.deepEqual(sent.filter(([kind]) => kind === "input"), [["input", "a", "ok"]]);
});

test("a pane that failed for now asks to be shown again once its wait is over", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { view, receive, retries } = setup();
  view.show("a");
  receive({ type: "pty-exit", pane_id: "a", code: 0 });
  context.mock.timers.tick(4_000);
  assert.deepEqual(retries, []);
  context.mock.timers.tick(2_000);
  assert.deepEqual(retries, ["a"]);
  assert.equal(view.show("a"), true, "and it attaches then");
  receive({ type: "attach-unavailable", pane_id: "a", code: "attach_unsupported" });
  context.mock.timers.tick(60_000);
  assert.deepEqual(retries, ["a"], "a pane that can never attach is not tried again");
});

test("a pane mirrored after a passing attach error attaches again once its wait is over, and the mirror ends", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { view, sent, host, receive, fallbacks, retries, term } = setup();
  view.show("a");
  receive({ type: "attach-error", pane_id: "a", code: "attach_failed" });
  assert.deepEqual(fallbacks, ["a"]);
  assert.equal(view.show("a"), false, "while the wait lasts the page mirrors it");
  assert.equal(view.mirror("a", "$ polled"), true);
  term().finishWrites();
  assert.ok(term().options.scrollback > 0);

  context.mock.timers.tick(5_100);
  assert.deepEqual(retries, ["a"]);
  const before = sent.length;
  assert.equal(view.show("a"), true, "the retry attaches the same pane");
  assert.deepEqual(sent.slice(before), [["attach", "a", { cols: 100, rows: 30 }]]);
  assert.equal(host.hidden, false);
  assert.equal(term().options.scrollback, 0, "herdr owns the scrollback again");
  assert.equal(view.mirror("a", "$ late poll"), false, "a poll that lands after the attach draws nothing");
  assert.notEqual(term().written.at(-1), mirrorFrame("$ late poll"));
});

test("a write that finishes after the page moved to another pane acknowledges nothing", () => {
  const { view, sent, receive, term } = setup();
  view.show("a");
  receive({ type: "pty-data", pane_id: "a", data: "screen", flow: { stream_id: "s", offset: 6 } });
  view.show("b");
  term().finishWrites();
  assert.ok(!sent.some(([kind]) => kind === "ack"));
});

test("output still being drawn when the socket reconnects is cleared and acknowledges nothing", () => {
  const { view, sent, receive, reconnect, term } = setup();
  view.show("a");
  receive({ type: "pty-data", pane_id: "a", data: "old", flow: { stream_id: "s1", offset: 3 } });
  reconnect();
  receive({ type: "pty-data", pane_id: "a", data: "new", flow: { stream_id: "s2", offset: 3 } });
  term().finishWrites();
  const written = term().written;
  assert.ok(written.indexOf("\x1bc", written.indexOf("old")) > written.indexOf("old"), "the reset comes after the old output, in the same queue");
  assert.ok(written.indexOf("new") > written.lastIndexOf("\x1bc"));
  assert.deepEqual(sent.filter(([kind]) => kind === "ack"), [["ack", "a", "s2", 3]]);
});

test("Ctrl+wheel stays on the page to size the font, and a selection offers a Copy button", async () => {
  const { view, host, copies, term } = setup();
  view.show("a");
  const wheel = term().wheelHandler;
  assert.equal(wheel({ ctrlKey: true, metaKey: false }), false, "xterm leaves Ctrl+wheel to the page");
  assert.equal(wheel({ ctrlKey: false, metaKey: true }), false);
  assert.equal(wheel({ ctrlKey: false, metaKey: false }), true, "a plain wheel still scrolls herdr");
  const bar = host.children.find((child) => child.className === "terminal-copy-bar");
  assert.equal(bar.hidden, true);
  term().select(0, 0, 5);
  assert.equal(bar.hidden, false, "shown over a selection");
  const written = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (text) => { written.push(text); } } } });
  try {
    const [copy] = bar.children;
    copy.click();
    await sleep(0);
  } finally {
    Object.defineProperty(globalThis, "navigator", original);
  }
  assert.deepEqual(written, ["xxxxx"]);
  assert.deepEqual(copies, [true]);
  assert.equal(bar.hidden, true, "gone once copied");
  term().select(0, 0, 2);
  bar.children[1].click();
  assert.equal(term().hasSelection(), false, "Cancel lets go of the selection");
});

test("a plain left drag selects text instead of reaching the program; other buttons keep xterm's own rule", () => {
  const { view, term } = setup();
  view.show("a");
  const forced = term()._core._selectionService.shouldForceSelection;
  assert.equal(forced({ button: 0, shiftKey: false }), true);
  assert.equal(forced({ button: 2, shiftKey: false }), false, "a right click still goes to the program");
  assert.equal(forced({ button: 2, shiftKey: true }), true, "Shift still forces it, as in xterm");
});

test("a mouse report reaches the program without counting as typing, so a selection survives the mouse moving", () => {
  const { view, term } = setup();
  view.show("a");
  const { coreService, coreMouseService } = term()._core;
  assert.equal(coreMouseService.triggerMouseEvent({}), true);
  coreService.triggerDataEvent("x", true);
  assert.deepEqual(coreService.inputs, [["\x1b[<35;1;1M", false], ["x", true]]);
});

test("the pinned xterm bundle still has the selection hook the page overrides", async () => {
  const { readFile } = await import("node:fs/promises");
  const bundle = await readFile(new URL("../public/vendor/xterm.mjs", import.meta.url), "utf8");
  assert.match(bundle, /shouldForceSelection\(e\)\{return/u);
  assert.match(bundle, /this\._selectionService\.shouldForceSelection\(/u);
  // Mouse reports go out as typing, which clears the selection; the page marks them otherwise.
  assert.match(bundle, /triggerMouseEvent\(e\)\{/u);
  assert.match(bundle, /this\._coreService\.triggerDataEvent\(t,!0\)/u);
  assert.match(bundle, /this\._coreService\.onUserInput\(\(\)=>\{this\.hasSelection&&this\.clearSelection\(\)\}\)/u);
});

test("over plain HTTP the copy falls back to the copy command and leaves nothing behind", async () => {
  const { view, host, body, ownerDocument, copies, term } = setup();
  view.show("a");
  const bar = host.children.find((child) => child.className === "terminal-copy-bar");
  term().select(0, 0, 3);
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async () => { throw new Error("insecure"); } } } });
  try {
    bar.children[0].click();
    await sleep(0);
    ownerDocument.copyWorks = false;
    term().select(0, 0, 3);
    bar.children[0].click();
    await sleep(0);
  } finally {
    Object.defineProperty(globalThis, "navigator", original);
  }
  assert.deepEqual(ownerDocument.executed, ["copy", "copy"]);
  assert.deepEqual(copies, [true, false], "a copy that did not work says so");
  assert.ok(body.children.every((scratch) => scratch.selected && scratch.removed), "each scratch field was used and removed");
});

test("a held finger selects as it moves, a moving one scrolls, two fingers or a pane change cancel the hold", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.WheelEvent ??= class { constructor(type, init) { Object.assign(this, init, { type }); } };
  const { view, host, term } = setup();
  host.getBoundingClientRect = () => ({ top: 0 });
  host.dispatchEvent = () => true;
  view.show("a");
  const bar = host.children.find((child) => child.className === "terminal-copy-bar");
  const target = (() => {
    const listeners = {};
    return { addEventListener: (type, listener) => { listeners[type] = listener; }, fire: (type, event) => listeners[type]?.(event) };
  })();
  const touches = (...points) => points.map(([clientX, clientY]) => ({ clientX, clientY }));
  const event = (...points) => ({ target, touches: touches(...points), preventDefault() {} });
  const start = (...points) => host.listeners.touchstart(event(...points));

  // 800x480 screen, 100x30 grid: cells are 8 by 16 pixels.
  start([20, 40]);
  context.mock.timers.tick(450);
  assert.equal(term().hasSelection(), true, "held still: selecting from that cell");
  target.fire("touchmove", event([100, 40]));
  assert.equal(term().getSelection().length, 11, "cells 2 to 12 of the row");
  assert.equal(bar.hidden, true, "no bar while the finger is down");
  target.fire("touchend", { type: "touchend", touches: [] });
  assert.equal(bar.hidden, false, "the bar once it lifts");

  start([20, 40]);
  assert.equal(term().hasSelection(), false, "a new touch lets go of the selection");
  target.fire("touchmove", event([20, 80]));
  context.mock.timers.tick(450);
  assert.equal(term().hasSelection(), false, "a finger that moved scrolls, it does not select");
  target.fire("touchend", { type: "touchend", touches: [] });

  start([20, 40]);
  start([20, 40], [200, 200]);
  context.mock.timers.tick(450);
  assert.equal(term().hasSelection(), false, "a second finger is a pinch");
  target.fire("touchend", { type: "touchend", touches: [] });

  start([20, 40]);
  view.show("b");
  context.mock.timers.tick(450);
  assert.equal(term().hasSelection(), false, "the hold ends with the pane");
});

test("a mirrored screen is redrawn whole, with every line break returning to the first column", () => {
  assert.equal(mirrorFrame("one\ntwo\r\nthree\n"), "\x1b[0m\x1b[3J\x1b[H\x1b[2Jone\r\ntwo\r\nthree");
  assert.equal(mirrorFrame(""), "\x1b[0m\x1b[3J\x1b[H\x1b[2J");
  assert.equal(mirrorFrame(null), "\x1b[0m\x1b[3J\x1b[H\x1b[2J");
  // Colours in the polled text are passed through for xterm to draw.
  assert.equal(mirrorFrame("\x1b[32mok\x1b[0m\n\n"), "\x1b[0m\x1b[3J\x1b[H\x1b[2J\x1b[32mok\x1b[0m\r\n");
});

test("a mirror fits its own frame even after following another page's grid", () => {
  const { view, receive, classes, term } = setup();
  view.show("a");
  receive({ type: "pane-geometry", pane_id: "a", cols: 160, rows: 50, owner: false });
  assert.equal(term().cols, 160);
  receive({ type: "attach-unavailable", pane_id: "a", code: "attach_unsupported" });
  assert.equal(view.mirror("a", "text"), true);
  assert.ok(!classes.has("is-adopted"));
  assert.equal(term().cols, 100);
  assert.equal(term().rows, 30);
});

test("a mirror keeps a scrollback to read back through, and holds new frames while the reader is scrolled up", () => {
  const { view, receive, term } = setup();
  view.show("a");
  assert.equal(term().options.scrollback, 0, "an attached pane scrolls in herdr");
  receive({ type: "attach-unavailable", pane_id: "a", code: "attach_unsupported" });
  view.mirror("a", "one");
  term().finishWrites();
  assert.ok(term().options.scrollback >= 200, "the polled lines above the screen can be scrolled back to");

  term().scrollTo(10, 40);
  const written = term().written.length;
  view.mirror("a", "two");
  view.mirror("a", "three");
  assert.equal(term().written.length, written, "nothing is redrawn under a reader scrolled up");
  term().scrollTo(20, 40);
  assert.equal(term().written.length, written);
  term().scrollTo(40, 40);
  assert.equal(term().written.at(-1), mirrorFrame("three"), "back at the bottom, only the newest frame is drawn");
  assert.equal(term().written.length, written + 1);

  view.show("b");
  assert.equal(term().options.scrollback, 0);
});

test("frames that come faster than xterm draws them collapse to the newest", () => {
  const { view, receive, term } = setup();
  view.show("a");
  receive({ type: "attach-unavailable", pane_id: "a", code: "attach_unsupported" });
  term().finishWrites();
  view.mirror("a", "one");
  const written = term().written.length;
  for (const text of ["two", "three", "four"]) view.mirror("a", text);
  assert.equal(term().written.length, written, "nothing more is queued while a frame is drawing");
  term().finishWrites();
  assert.deepEqual(term().written.slice(written - 1), [mirrorFrame("one"), mirrorFrame("four")]);
  term().finishWrites();
  assert.equal(term().written.length, written + 1);
});

test("a pane that cannot attach is mirrored read-only, and attaching again takes over the screen", () => {
  const { view, sent, host, receive, fallbacks, term } = setup();
  view.show("a");
  receive({ type: "attach-unavailable", pane_id: "a", code: "attach_unsupported" });
  assert.deepEqual(fallbacks, ["a"]);
  assert.equal(host.hidden, true, "nothing is on screen until the mirror draws");
  assert.equal(view.show("a"), false);

  assert.equal(view.mirror("a", "$ ls\nfile"), true);
  assert.equal(host.hidden, false);
  assert.equal(term().written.at(-1), mirrorFrame("$ ls\nfile"));
  assert.equal(term().written.at(-2), "\x1bc", "the attach's modes are reset before the first frame");
  const resets = term().resets;
  term().finishWrites();
  view.mirror("a", "$ ls\nfile\n$");
  assert.equal(term().resets, resets, "later frames redraw without a reset");
  assert.equal(term().written.at(-1), mirrorFrame("$ ls\nfile\n$"));

  // Keystrokes in the mirror reach nothing; the page's composer sends instead.
  const before = sent.length;
  term().type("x");
  receive({ type: "input-ready", pane_id: "a" });
  term().type("y");
  assert.deepEqual(sent.slice(before).filter(([kind]) => kind === "input"), []);

  // Another pane that can attach replaces the mirror.
  assert.equal(view.show("b"), true);
  assert.deepEqual(sent.at(-1), ["attach", "b", { cols: 100, rows: 30 }]);
  assert.equal(view.mirror("b", "text"), false, "an attached pane is never overdrawn by polled text");
  // No pane at all hides the terminal.
  view.show(null);
  assert.equal(host.hidden, true);
  view.mirror("a", "again");
  view.show(null);
  assert.equal(host.hidden, true);
});


test("screenText says whose screen it is and whether it can be trusted", () => {
  const { view, receive, term, host } = setup();
  // no terminal yet
  assert.deepEqual(view.screenText(), { paneId: null, text: "", cols: 0, fresh: false });
  view.show("a");
  // the new stream has drawn nothing yet
  assert.equal(view.screenText().paneId, "a");
  assert.equal(view.screenText().fresh, false, "first frame not drawn");
  term().screen = ["$ sudo true", "[sudo] password for me: ", "", ""];
  receive({ type: "pty-data", pane_id: "a", data: "x" });
  assert.equal(view.screenText().fresh, false, "written but not yet drawn");
  term().finishWrites();
  const screen = view.screenText(8);
  assert.deepEqual(screen, { paneId: "a", text: "$ sudo true\n[sudo] password for me:", cols: 100, fresh: true });
  // more output on its way (it may be the prompt itself): not the screen yet
  receive({ type: "pty-data", pane_id: "a", data: "more" });
  assert.equal(view.screenText().fresh, false, "output still being drawn");
  term().finishWrites();
  assert.equal(view.screenText().fresh, true);
  // another pane: cleared again until its first frame is drawn
  view.show("b");
  assert.deepEqual([view.screenText().paneId, view.screenText().fresh], ["b", false]);
  receive({ type: "pty-data", pane_id: "b", data: "y" });
  term().finishWrites();
  assert.equal(view.screenText().fresh, true);
  // data of the pane left behind does not count for the new stream
  view.show("a");
  term().finishWrites();
  assert.equal(view.screenText().fresh, false);
  // parked (the Chat lens left the terminal alone)
  receive({ type: "pty-data", pane_id: "a", data: "z" });
  term().finishWrites();
  assert.equal(view.screenText().fresh, true);
  view.show(null);
  assert.equal(view.screenText().paneId, null);
  assert.equal(view.screenText().fresh, false, "parked");
  assert.equal(host.hidden, true);
});

test("a mirrored screen is not trusted while a frame is held back or before it is drawn", () => {
  const { view, term } = setup();
  view.mirror("m", "$ ");
  assert.equal(view.screenText().paneId, "m");
  assert.equal(view.screenText().fresh, false, "frame still being drawn");
  term().finishWrites();
  assert.equal(view.screenText().fresh, true);
  term().scrollTo(0, 10); // the reader scrolled up
  view.mirror("m2", "x");
  view.mirror("m2", "[sudo] password for me:");
  assert.equal(view.screenText().fresh, false, "a held frame");
});

test("Reconnect on one failed pane leaves another's own retry alone", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { view, receive, retries } = setup();
  view.show("a");
  receive({ type: "attach-unavailable", pane_id: "a", code: "server_unavailable" });
  view.show("b");
  receive({ type: "attach-unavailable", pane_id: "b", code: "server_unavailable" });
  assert.equal(view.retryNow("a"), true);
  assert.deepEqual(retries, ["a"]);
  context.mock.timers.tick(6_000);
  assert.deepEqual(retries, ["a", "b"], "b still came back on its own");
});

test("a failed attach tells the page why and until when, and Reconnect tries it now", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { view, receive, retries, problems } = setup();
  view.show("a");
  receive({ type: "attach-unavailable", pane_id: "a", code: "server_unavailable", message: "Herdr socket is unavailable" });
  assert.deepEqual(problems, [{ code: "server_unavailable", message: "Herdr socket is unavailable", retryAt: Date.now() + 5_000 }]);
  assert.equal(view.show("a"), false);
  assert.equal(view.retryNow("a"), true);
  assert.deepEqual(retries, ["a"], "asked to show it again now");
  assert.equal(view.show("a"), true, "and it attaches");
  context.mock.timers.tick(10_000);
  assert.deepEqual(retries, ["a"], "the skipped wait does not fire later");
  assert.equal(view.retryNow("a"), false, "a pane that is not waiting has nothing to skip");
  receive({ type: "pty-exit", pane_id: "a", code: 0 });
  assert.equal(problems.at(-1).code, "ended", "an attach herdr ended says so");
  view.show("b");
  receive({ type: "attach-error", pane_id: "b", message: "spawn failed" });
  assert.equal(problems.at(-1).code, "attach_failed", "an error without a code is a failed attach");
  view.show("c");
  receive({ type: "attach-unavailable", pane_id: "c", code: "attach_unsupported" });
  assert.equal(problems.at(-1).retryAt, Infinity, "never tried again");
});

test("disposing a terminal also disposes xterm's screen DPR monitor, once, and copes with its absence", () => {
  const calls = [];
  const monitor = { dispose: () => calls.push("monitor") };
  const term = {
    _core: { viewport: {}, _coreBrowserService: { _screenDprMonitor: monitor } },
    dispose() { calls.push("term"); this._core._coreBrowserService = undefined; },
  };
  disposeTerminal(term);
  assert.deepEqual(calls, ["term", "monitor"]);
  const bare = { _core: { viewport: {} }, dispose() { calls.push("bare"); } };
  disposeTerminal(bare);
  disposeTerminal({ _core: { viewport: {}, _coreBrowserService: { _screenDprMonitor: {} } }, dispose() {} });
  assert.equal(calls.at(-1), "bare");
});

test("link scans run at most every interval, the last request is never lost, and flush scans on the next frame", () => {
  let time = 0;
  const timers = [];
  const frames = [];
  let scans = 0;
  const scheduler = createScanScheduler(() => { scans += 1; }, {
    interval: 250, now: () => time,
    setTimer: (fn, ms) => timers.push({ fn, at: time + ms, live: true }) - 1,
    clearTimer: (id) => { timers[id].live = false; },
    frame: (fn) => frames.push(fn) - 1,
    cancelFrame: (id) => { frames[id] = null; },
  });
  const runFrames = () => { for (const fn of frames.splice(0)) fn?.(); };
  const advance = (to) => { time = to; for (const t of timers) if (t.live && t.at <= to) { t.live = false; t.fn(); } runFrames(); };
  scheduler.schedule();
  scheduler.schedule();
  runFrames();
  assert.equal(scans, 1);
  time = 100;
  scheduler.schedule();
  scheduler.schedule();
  runFrames();
  assert.equal(scans, 1, "held until the interval is over");
  advance(250);
  assert.equal(scans, 2, "the held request runs once at the end of the interval");
  time = 300;
  scheduler.schedule();
  scheduler.flush();
  runFrames();
  assert.equal(scans, 3, "flush does not wait");
  advance(400);
  assert.equal(scans, 3, "the held request was replaced by the flush");
  scheduler.schedule();
  scheduler.cancel();
  advance(1000);
  assert.equal(scans, 3);
});

// xterm 5.5's RenderService holds its renderer in a MutableDisposable (`_renderer.value`).
function renderedTerm() {
  const calls = [];
  // A DOM renderer has rows of elements (the fields the page tells it by); a WebGL one does not.
  const renderer = (name, dom = true) => ({
    name, ...(dom ? { _rowContainer: {}, _rowFactory: {} } : {}),
    handleSelectionChanged(start, end, column) { calls.push([name, start, end, column]); },
  });
  const renderService = {
    _renderer: { value: renderer("dom") },
    setRenderer(next) { this._renderer.value = next; },
  };
  return { term: { _core: { _renderService: renderService } }, calls, renderer, renderService };
}

test("an empty selection that stays empty does not redraw the rows; one that starts or ends does", () => {
  const { term, calls, renderService } = renderedTerm();
  assert.equal(skipEmptySelectionRedraws(term), true);
  const changed = (start, end) => renderService._renderer.value.handleSelectionChanged(start, end, false);
  // the first call is drawn: what was there before is not known
  changed(undefined, undefined);
  // a scroll with nothing selected, over and over
  for (let index = 0; index < 5; index += 1) changed(undefined, undefined);
  assert.equal(calls.length, 1);
  changed([0, 1], [4, 1]);
  changed([0, 2], [4, 2]);
  // the selection let go is drawn once, so its highlight goes
  changed(undefined, undefined);
  changed(undefined, undefined);
  // half a selection is none, and so is the empty one a click leaves
  changed([0, 1], undefined);
  changed([3, 1], [3, 1]);
  assert.deepEqual(calls.map(([, start, end]) => [start, end]), [
    [undefined, undefined], [[0, 1], [4, 1]], [[0, 2], [4, 2]], [undefined, undefined],
  ]);
});

test("a renderer set later is wrapped too, once, and a terminal without the hook is left alone", () => {
  const { term, calls, renderer, renderService } = renderedTerm();
  skipEmptySelectionRedraws(term);
  skipEmptySelectionRedraws(term);
  const next = renderer("other");
  renderService.setRenderer(next);
  assert.equal(renderService._renderer.value, next);
  for (let index = 0; index < 3; index += 1) next.handleSelectionChanged(undefined, undefined, false);
  next.handleSelectionChanged([1, 1], [2, 1], true);
  assert.deepEqual(calls.map(([name, start]) => [name, start]), [["other", undefined], ["other", [1, 1]]]);
  assert.equal(skipEmptySelectionRedraws({}), false);
  assert.equal(skipEmptySelectionRedraws(null), false);
  assert.equal(skipEmptySelectionRedraws({ _core: { _renderService: { _renderer: {} } } }), false);
});

test("a WebGL renderer is left as xterm made it, and the DOM renderer that follows its loss is wrapped", () => {
  const { term, calls, renderer, renderService } = renderedTerm();
  skipEmptySelectionRedraws(term);
  const webgl = renderer("webgl", false);
  renderService.setRenderer(webgl);
  for (let index = 0; index < 3; index += 1) webgl.handleSelectionChanged(undefined, undefined, false);
  assert.equal(calls.filter(([name]) => name === "webgl").length, 3, "every change reaches the WebGL renderer");
  const dom = renderer("dom again");
  renderService.setRenderer(dom);
  for (let index = 0; index < 3; index += 1) dom.handleSelectionChanged(undefined, undefined, false);
  assert.equal(calls.filter(([name]) => name === "dom again").length, 1);
});

test("the pinned xterm bundle has the WebGL addon, and its DOM renderer the fields the page tells it by", async () => {
  const { readFile } = await import("node:fs/promises");
  const bundle = await readFile(new URL("../public/vendor/xterm.mjs", import.meta.url), "utf8");
  assert.match(bundle, /\bas WebglAddon\b/u);
  assert.match(bundle, /this\._rowContainer=/u);
  assert.match(bundle, /this\._rowFactory=/u);
});

// A WebGL addon stand-in: `fail` makes it throw as the real one does without
// WebGL2; `lose()` plays the browser taking its context away.
function webglAddon({ fail = false } = {}) {
  const made = [];
  class WebglAddon {
    constructor() { this.disposed = false; this.lossListeners = []; made.push(this); }
    activate(term) { if (fail) throw new Error("WebGL2 not supported null"); this.term = term; }
    onContextLoss(listener) { this.lossListeners.push(listener); return { dispose() {} }; }
    lose() { for (const listener of this.lossListeners) listener(); }
    dispose() { this.disposed = true; }
  }
  return { WebglAddon, made };
}

function setupWebgl({ fail = false, ...options } = {}) {
  const addon = webglAddon({ fail });
  const made = setup({ ...options, xtermExtra: { WebglAddon: addon.WebglAddon } });
  return { ...made, addons: addon.made };
}

test("a shown terminal draws with WebGL, and one whose WebGL fails to start keeps the DOM", (context) => {
  context.mock.method(console, "warn", () => {});
  const ok = setupWebgl();
  assert.equal(ok.view.renderer, null, "no terminal yet");
  ok.view.show("a");
  assert.equal(ok.addons.length, 1);
  assert.equal(ok.view.renderer, "webgl");
  assert.equal(ok.host.dataset.terminalRenderer, "webgl");
  ok.view.refit();
  ok.view.show("b");
  assert.equal(ok.addons.length, 1, "one addon per terminal");
  ok.view.dispose();

  const broken = setupWebgl({ fail: true });
  broken.view.show("a");
  assert.equal(broken.view.renderer, "dom");
  assert.equal(broken.host.dataset.terminalRenderer, "dom");
  assert.equal(broken.addons[0].disposed, true, "the addon that failed is let go");
  broken.view.refit();
  broken.view.show("b");
  assert.equal(broken.addons.length, 1, "not tried again in that terminal");
  broken.receive({ type: "pty-data", pane_id: "b", data: "still drawn" });
  assert.ok(broken.term().written.includes("still drawn"));
  broken.view.dispose();
});

test("WebGL is not used when the DOM is asked for, without the addon, or before the frame has a size", () => {
  const dom = setupWebgl({ renderer: "dom" });
  dom.view.show("a");
  assert.equal(dom.addons.length, 0);
  assert.equal(dom.view.renderer, "dom");
  dom.view.dispose();

  const none = setup();
  none.view.show("a");
  assert.equal(none.view.renderer, "dom", "a bundle without the addon draws with the DOM");
  none.view.dispose();

  const hidden = setupWebgl();
  hidden.host.clientWidth = 0;
  hidden.view.show("a");
  assert.equal(hidden.addons.length, 0, "a frame with no size yet waits");
  hidden.host.clientWidth = 800;
  hidden.view.refit();
  assert.equal(hidden.view.renderer, "webgl", "it starts once the frame has a size");
  hidden.view.dispose();
});

test("a lost WebGL context goes back to the DOM at once, tries once more later, and keeps the DOM after a second loss", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, addons, host, receive, term } = setupWebgl();
  view.show("a");
  addons[0].lose();
  assert.equal(addons[0].disposed, true);
  assert.equal(view.renderer, "dom");
  assert.equal(host.dataset.terminalRenderer, "dom");
  receive({ type: "pty-data", pane_id: "a", data: "after the loss" });
  assert.ok(term().written.includes("after the loss"), "output still draws");
  view.refit();
  assert.equal(addons.length, 1, "not again before the wait is over");
  context.mock.timers.tick(WEBGL_RETRY_MS);
  assert.equal(addons.length, 2);
  assert.equal(view.renderer, "webgl");
  addons[1].lose();
  context.mock.timers.tick(WEBGL_RETRY_MS * 2);
  view.refit();
  assert.equal(addons.length, 2, "two losses: the DOM for good");
  assert.equal(view.renderer, "dom");
  view.dispose();
});

test("a page gives WebGL to only so many terminals, and one let go makes room", () => {
  const views = [];
  for (let index = 0; index <= MAX_WEBGL_TERMINALS; index += 1) {
    const made = setupWebgl();
    made.view.show(`p${index}`);
    views.push(made);
  }
  assert.equal(views.filter(({ view }) => view.renderer === "webgl").length, MAX_WEBGL_TERMINALS);
  assert.equal(views.at(-1).view.renderer, "dom");
  views[0].view.dispose();
  assert.equal(views.at(-1).view.renderer, "webgl", "the one waiting takes the context given back");
  views[1].view.show(null);
  const late = setupWebgl();
  late.view.show("late");
  assert.equal(late.view.renderer, "webgl", "a hidden terminal's context goes to the next shown");
  late.view.dispose();
  for (const { view } of views) view.dispose();
});

test("a hidden terminal gives its WebGL context back, not as a loss, and takes one again when shown", () => {
  const { view, addons } = setupWebgl();
  view.show("a");
  for (let round = 0; round < 3; round += 1) {
    view.show(null);
    assert.equal(addons.at(-1).disposed, true, "let go while hidden");
    assert.equal(view.renderer, "dom");
    view.show("a");
    assert.equal(view.renderer, "webgl", "WebGL again once shown, however often");
  }
  assert.equal(addons.length, 4);
  view.dispose();

  // Hidden terminals hold none of the page's contexts: a page of more
  // terminals than that, most of them put away, still draws the shown ones with WebGL.
  const views = [];
  for (let index = 0; index < MAX_WEBGL_TERMINALS; index += 1) {
    const made = setupWebgl();
    made.view.show(`p${index}`);
    made.view.show(null);
    views.push(made);
  }
  const shown = setupWebgl();
  shown.view.show("q");
  assert.equal(shown.view.renderer, "webgl");
  shown.view.dispose();
  for (const { view: other } of views) other.dispose();

  // A mirror put away lets go too.
  const mirror = setupWebgl();
  mirror.view.mirror("m", "text");
  assert.equal(mirror.view.renderer, "webgl");
  mirror.view.show(null);
  assert.equal(mirror.view.renderer, "dom");
  mirror.view.dispose();
});

test("WebGL that was due while the page was in the background starts when the page comes back", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, addons, ownerDocument } = setupWebgl();
  ownerDocument.hidden = true;
  view.show("a");
  assert.equal(addons.length, 0, "not while the page is hidden");
  ownerDocument.setHidden(false);
  assert.equal(view.renderer, "webgl", "the page coming back starts it");
  // A retry that falls due in the background waits for the page too.
  addons[0].lose();
  ownerDocument.setHidden(true);
  context.mock.timers.tick(WEBGL_RETRY_MS);
  assert.equal(addons.length, 1);
  ownerDocument.setHidden(false);
  assert.equal(addons.length, 2);
  assert.equal(view.renderer, "webgl");
  view.dispose();
  assert.equal(ownerDocument.visibilityListeners.size, 0, "a terminal let go stops listening");
});

test("the canvas losing its context goes to the DOM at once, without the addon's 3 s wait", () => {
  const { view, addons, term } = setupWebgl();
  view.show("a");
  for (const listener of term().contextLostListeners) listener(new Event("webglcontextlost"));
  assert.equal(view.renderer, "dom");
  assert.equal(addons[0].disposed, true);
  addons[0].lose();
  assert.equal(view.renderer, "dom", "the addon's own late word changes nothing more");
  view.dispose();
});

test("contexts lost while the page is in the background are not counted, and WebGL starts again when it is back", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { view, addons, ownerDocument } = setupWebgl();
  view.show("a");
  for (let round = 0; round < 3; round += 1) {
    ownerDocument.hidden = true;
    addons.at(-1).lose();
    assert.equal(view.renderer, "dom");
    ownerDocument.setHidden(false);
    assert.equal(view.renderer, "webgl", `back with WebGL after background loss ${round + 1}`);
  }
  // A loss in view still counts: tried again after the wait.
  addons.at(-1).lose();
  assert.equal(view.renderer, "dom");
  context.mock.timers.tick(WEBGL_RETRY_MS);
  assert.equal(view.renderer, "webgl");
  view.dispose();
});
