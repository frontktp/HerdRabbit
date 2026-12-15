// The selected pane's terminal, as herdr draws it: the server's `herdr terminal
// attach` stream written into xterm.js, with typing and size going back to it.
// Adapted from herdr-web-ui (MIT), src/components/PaneTerminal.tsx.
import { matchHerdrWidths } from "./terminal-widths.js?v=1.4.75";
import { findScreenLinks } from "./terminal-links.js?v=1.4.75";
import { createTouchScroller } from "./touch-scroll.js?v=1.4.75";
import { cellAt, selectionRun } from "./terminal-selection.js?v=1.4.75";
import { findOccurrences } from "./terminal-find.js?v=1.4.75";

const RESIZE_DEBOUNCE_MS = 80;
// herdr scrolls this many lines per wheel notch (measured on herdr 0.9.3).
const LINES_PER_NOTCH = 3;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 18;
// A finger held this long without moving starts selecting text.
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

// One terminal row as text, with the cell each character starts in: a wide
// character (Hangul, CJK, emoji) takes two cells but one place in the text.
function rowText(line, cols) {
  let text = "";
  const cells = [];
  for (let x = 0; x < cols; x += 1) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    for (let index = 0; index < chars.length; index += 1) cells.push(x);
    text += chars;
  }
  cells.push(cols);
  return { text, cells };
}

// Colors come from the page's own terminal palette, so both views look alike.
function themeFrom(element) {
  const style = getComputedStyle(element);
  const color = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  return {
    background: color("--terminal-bg", "#111"),
    foreground: color("--terminal-text", "#ddd"),
    cursor: color("--terminal-text", "#ddd"),
  };
}

// A pane that cannot attach is mirrored: the screen the page polls, drawn over
// the whole terminal each time. Clear the scrollback and the screen, home,
// and every line break as CRLF,
// since the polled text has bare LFs and xterm would otherwise step down
// without returning to the first column. One trailing line break is dropped so
// the last line is not scrolled away under a full screen. Lines above the
// screen land in xterm's own scrollback, which a mirror turns on.
export function mirrorFrame(text) {
  const body = String(text ?? "").replace(/\r?\n$/u, "").replace(/\r?\n/gu, "\r\n");
  return `\x1b[0m\x1b[3J\x1b[H\x1b[2J${body}`;
}

// Enough for every line the page polls for a mirror.
const MIRROR_SCROLLBACK = 1000;

// `connection` is the page's terminal socket; `onFallback(paneId, problem)` hears
// that a pane cannot attach, so the page mirrors its polled screen instead.
// `problem` is { code, message, retryAt }: the server's reason ("ended" when
// herdr ended the attach), and when it is tried again (Infinity: never).
// `keepSize` makes a viewer that never sets the pane's size (a cell of the
// pane grid): it attaches at the pane's own grid, sends no resize, and fits
// that grid into its frame by the font size instead. `quietReplies` (on with
// keepSize) keeps xterm's own answers to the program's queries from being typed
// into the pane. A terminal that sizes its pane never sizes it below `minCols`
// by `minRows` (a frame smaller than that shows the corner of that grid), and
// tells the pane its size once its frame has kept still `resizeDelay` ms.
// xterm queues work of its own that it does not cancel when disposed: its
// viewport measures itself on a timer once the terminal opens, and on an
// animation frame after each screen reset (the clear every new pane starts
// with). Run on a disposed terminal, or on one whose renderer was never made
// (opened, then hidden before xterm measured it), that work reads a renderer
// that is not there and throws. A terminal let go has nothing left to
// measure, so that work is made a no-op before xterm is disposed.
// xterm also never disposes its screen DPR monitor, which keeps a window
// `resize` and a media-query listener per terminal alive for good; it is let
// go here once xterm is.
// (xterm 5.5 private API; the bundle is pinned.)
// xterm 5.5 asks the renderer to redraw the selection on every scroll, and
// its DOM renderer then rebuilds every row even with nothing selected: under
// streaming output that is the whole screen once per scrolled line. A change
// from no selection to no selection (none, or the empty one a click leaves)
// is let go; any other is drawn as before.
// A renderer set later (xterm makes one in open(); an addon may set another)
// is wrapped too, but only a DOM one: the WebGL renderer redraws a selection
// change into its next frame at no more cost, and is left as xterm made it.
// Private API, pinned with the bundle: missing, nothing changes.
export function isDomRenderer(renderer) {
  return Boolean(renderer) && "_rowContainer" in renderer && "_rowFactory" in renderer;
}

export function skipEmptySelectionRedraws(term) {
  const renderService = term?._core?._renderService;
  const holder = renderService?._renderer;
  if (!holder || typeof renderService.setRenderer !== "function") return false;
  const wrap = (renderer) => {
    if (!isDomRenderer(renderer) || typeof renderer.handleSelectionChanged !== "function" || renderer.handleSelectionChanged.skipsEmpty) return;
    const redraw = renderer.handleSelectionChanged;
    // Unknown until the first call, which is drawn.
    let had = true;
    const handleSelectionChanged = function (start, end, columnSelectMode) {
      // A click leaves a selection that starts and ends on the same cell: nothing is selected.
      const has = Boolean(start && end) && (start[0] !== end[0] || start[1] !== end[1]);
      if (!has && !had) return undefined;
      had = has;
      return redraw.call(this, start, end, columnSelectMode);
    };
    handleSelectionChanged.skipsEmpty = true;
    renderer.handleSelectionChanged = handleSelectionChanged;
  };
  wrap(holder.value);
  const setRenderer = renderService.setRenderer;
  renderService.setRenderer = function (renderer) {
    wrap(renderer);
    return setRenderer.call(this, renderer);
  };
  return true;
}

export function disposeTerminal(term) {
  const viewport = term?._core?.viewport;
  if (viewport) {
    viewport.syncScrollArea = () => {};
    viewport._innerRefresh = () => {};
  } else if (term) {
    console.warn("xterm's viewport is missing: a terminal let go at once may still measure itself.");
  }
  const dprMonitor = term?._core?._coreBrowserService?._screenDprMonitor;
  term?.dispose();
  dprMonitor?.dispose?.();
}

// Terminals are drawn by the GPU (xterm's WebGL addon) where the browser can,
// and by the DOM where it cannot: no WebGL2, the addon failing to start, or
// `renderer: "dom"` asked for. A browser keeps only so many WebGL contexts
// per page (16 in Chrome) and drops the oldest past that, so this page gives
// at most MAX_WEBGL_TERMINALS shown terminals one at a time; the rest use the
// DOM, and take a context as one is given back (a terminal hidden or let go).
// A context the browser takes away (the GPU reset, or a phone reclaiming it
// in the background) sends that terminal back to the DOM at once; it tries
// WebGL again once, WEBGL_RETRY_MS later, and after a second loss keeps the
// DOM for good. A loss while the page is in the background is not counted:
// WebGL starts again when the page comes back.
export const MAX_WEBGL_TERMINALS = 8;
export const WEBGL_RETRY_MS = 5_000;
export const MAX_WEBGL_LOSSES = 2;
let webglTerminals = 0;
// Shown terminals that found every context taken: the first to be given back
// goes to them, in the order they asked.
const webglWaiting = new Set();
function returnWebglContext() {
  webglTerminals -= 1;
  for (const retry of webglWaiting) {
    if (webglTerminals >= MAX_WEBGL_TERMINALS) break;
    webglWaiting.delete(retry);
    retry();
  }
}

// How often the screen is scanned for links and find marks at most. Every
// rendered frame of a streaming pane used to scan the whole screen.
const LINK_SCAN_INTERVAL_MS = 250;

// Runs `run` on a frame, but not again sooner than `interval` after it last
// ran: a request inside that time is held and runs once, at its end, so the
// last state is always scanned. `flush` asks for a run on the next frame
// whatever the time. The clocks are parameters so a test can drive them.
export function createScanScheduler(run, { interval = LINK_SCAN_INTERVAL_MS, now = () => performance.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
  frame = (fn) => requestAnimationFrame(fn), cancelFrame = (id) => cancelAnimationFrame(id) } = {}) {
  let last = -Infinity;
  let pending = null;
  const fire = () => {
    pending = null;
    last = now();
    run();
  };
  const start = (wait) => {
    pending = wait > 0
      ? { id: setTimer(() => { pending = { frame: true, id: frame(fire) }; }, wait), frame: false }
      : { id: frame(fire), frame: true };
  };
  const cancel = () => {
    if (!pending) return;
    if (pending.frame) cancelFrame(pending.id); else clearTimer(pending.id);
    pending = null;
  };
  return {
    schedule() { if (!pending) start(last + interval - now()); },
    flush() { cancel(); start(0); },
    cancel,
  };
}

export function createAttachedTerminal({ host, connection, xterm, fontSize, onFallback, onStateChange = () => {},
  onWebLink = (uri) => window.open(uri, "_blank", "noopener,noreferrer"),
  isLinkablePath = () => false, onPath = () => {}, onFontSizeChange = () => {}, onRetry = () => {},
  onCopy = () => {}, onViewMoved = () => {}, onMirrorInput = null, keepSize = false, quietReplies = keepSize,
  minCols = 1, minRows = 1, resizeDelay = RESIZE_DEBOUNCE_MS, renderer = "auto" }) {
  const { Terminal, FitAddon, UnicodeGraphemesAddon, WebglAddon } = xterm;
  let term = null;
  // The finger scroll; a glide stops when the pane changes or goes away.
  let scroller = null;
  // The Copy bar over a selection, and the finger selecting, if one is.
  let copyBar = null;
  let selecting = null;
  // A finger held still, before it starts selecting.
  let pressTimer = null;
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
  let fit = null;
  let sizeWatch = null;
  let paneId = null;
  let resizeTimer = null;
  // Panes this page could not attach, and until when: they are mirrored
  // meanwhile. Only a pane that can never attach here stays mirrored.
  const unavailable = new Map();
  const RETRY_ATTACH_MS = 5_000;
  let held = false;
  let ready = false;
  // Whether this page sets the pane's size. Another page that is in use sets
  // it otherwise, and this one shows that grid as it is.
  let owner = !keepSize;
  // The pane drawn from polled text rather than attached, if one is. Nothing
  // typed into the terminal reaches it: `type` below only writes to an
  // attached pane.
  let mirrored = null;
  // The newest frame held back while the reader is scrolled up in a mirror,
  // or while xterm is still drawing the one before: drawn once they are back
  // at the bottom and xterm is done, so frames never pile up in its queue.
  let heldFrame = null;
  // False from a screen clear until the first output of the new stream is drawn.
  let drawn = false;
  let drawingFrame = false;
  // Writes handed to xterm and not drawn yet (pty data and mirror frames).
  let writesInFlight = 0;
  // A phone keyboard is up, and the frame's height when it last fitted.
  let keyboardOpen = false;
  let fullHeight = 0;
  // Let go for good (dispose): nothing here touches the terminal again.
  let disposed = false;
  // The WebGL addon while it draws this terminal, the contexts it lost, and
  // the wait before it is tried again; `webglBroken`: it could not start here.
  let webgl = null;
  let webglLosses = 0;
  let webglRetry = null;
  let webglBroken = false;

  function create() {
    term = new Terminal({
      // herdr owns the scrollback: the stream lives in the alternate screen and
      // the wheel goes to herdr as mouse reports.
      scrollback: 0,
      allowProposedApi: true,
      convertEol: false,
      fontSize,
      fontFamily: getComputedStyle(host).getPropertyValue("--mono").trim() || "monospace",
      theme: themeFrom(host),
      macOptionClickForcesSelection: true,
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.onScroll(drawHeldFrame);
    matchHerdrWidths(term, UnicodeGraphemesAddon);
    // Web addresses and file paths the page can show are found on the whole
    // screen, so one an agent's output wrapped onto the next row is still one
    // link. They are underlined all the time, not only under a mouse: on a
    // phone nothing hovers, and a link has to be seen to be tapped.
    term.registerLinkProvider({
      provideLinks(y, callback) {
        const row = y - 1 - term.buffer.active.viewportY;
        const links = screenLinks.filter((link) => link.segments.some((segment) => segment.row === row)).map((link) => {
          const first = link.segments[0];
          const last = link.segments.at(-1);
          const top = term.buffer.active.viewportY + 1;
          return {
            range: { start: { x: first.start + 1, y: top + first.row }, end: { x: last.end, y: top + last.row } },
            text: link.target,
            // A drag that selects part of a link is not a click on it.
            activate: (event) => {
              if (event.button !== 0 || term.hasSelection()) return;
              if (link.kind === "url") onWebLink(link.target);
              else onPath(link.target);
            },
          };
        });
        callback(links.length ? links : undefined);
      },
    });
    term.open(host);
    if (!skipEmptySelectionRedraws(term)) {
      console.warn("xterm's renderer hook is missing: every scroll redraws the whole screen.");
    }
    const screen = term.element?.querySelector(".xterm-screen");
    if (screen) {
      marks = screen.ownerDocument.createElement("div");
      marks.className = "terminal-link-marks";
      findMarks = screen.ownerDocument.createElement("div");
      findMarks.className = "terminal-find-marks";
      screen.append(findMarks, marks);
    }
    // The reader moving the view (the wheel, or a finger, which becomes the
    // wheel) leaves a found match's place on screen unknown.
    host.addEventListener("wheel", (event) => {
      if (!event.ctrlKey && !event.metaKey && event.deltaY !== 0) onViewMoved();
    }, { capture: true, passive: true });
    term.onRender(scheduleLinks);
    term.onResize(scheduleLinksNow);
    // Ctrl+V pastes through the browser (xterm brackets it); Ctrl+C copies a selection.
    // Ctrl+Enter is a line feed, Ctrl+J, as a native terminal gives it: a new
    // line in Claude Code and Codex rather than sending. xterm alone would make
    // it a plain Enter.
    term.attachCustomKeyEventHandler((event) => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return true;
      // mid-composition the IME owns the key, as xterm itself leaves it
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        if (event.type === "keydown") {
          event.preventDefault();
          type("\n");
        }
        return false;
      }
      const key = event.key.toLowerCase();
      if (key === "v") return false;
      if (key === "c" && term.hasSelection()) {
        if (event.type === "keydown") {
          event.preventDefault();
          void copySelection();
        }
        return false;
      }
      return true;
    });
    // Ctrl+wheel, and a trackpad pinch, size the font on the page; xterm would
    // pass them on to herdr as a scroll.
    term.attachCustomWheelEventHandler((event) => !(event.ctrlKey || event.metaKey));
    // herdr's attach selects nothing itself, so a plain left drag selects text
    // here, as on any page, instead of going to the program as mouse reports.
    // The wheel still scrolls herdr. (xterm 5.5 private API; the bundle is pinned.)
    const selectionService = term._core?._selectionService;
    if (typeof selectionService?.shouldForceSelection === "function") {
      const forced = selectionService.shouldForceSelection.bind(selectionService);
      selectionService.shouldForceSelection = (event) => event.button === 0 || forced(event);
    } else {
      console.warn("xterm's selection hook is missing: a mouse drag goes to the program, and only Shift+drag selects.");
    }
    // xterm sends a mouse report as typing, and typing clears the selection: under
    // a program that tracks the mouse, as Claude Code does, the first move after
    // a drag dropped what was just selected. Reports still reach the program;
    // only real typing clears the selection. (xterm 5.5 private API, pinned.)
    const mouse = term._core?.coreMouseService;
    const input = term._core?.coreService;
    if (typeof mouse?.triggerMouseEvent === "function" && typeof input?.triggerDataEvent === "function") {
      let reporting = false;
      const report = mouse.triggerMouseEvent.bind(mouse);
      mouse.triggerMouseEvent = (event) => {
        reporting = true;
        try { return report(event); } finally { reporting = false; }
      };
      const send = input.triggerDataEvent.bind(input);
      input.triggerDataEvent = (data, wasUserInput) => {
        // A viewer's xterm answers what herdr asks of an attaching terminal (mode
        // and device attribute queries) and reports focus by itself; sent to the
        // pane those answers land as typed text, in a shell's prompt or an
        // agent's input box. A viewer sends only real typing and mouse reports.
        if (quietReplies && !wasUserInput && !reporting) return;
        send(data, wasUserInput && !reporting);
      };
    } else {
      console.warn("xterm's mouse report hook is missing: moving the mouse over a program that tracks it clears the selection.");
    }
    copyBar = host.ownerDocument.createElement("div");
    copyBar.className = "terminal-copy-bar";
    copyBar.hidden = true;
    const copyButton = host.ownerDocument.createElement("button");
    copyButton.type = "button";
    copyButton.textContent = "Copy";
    copyButton.addEventListener("click", () => void copySelection());
    const dismissButton = host.ownerDocument.createElement("button");
    dismissButton.type = "button";
    dismissButton.textContent = "Cancel";
    dismissButton.addEventListener("click", () => term.clearSelection());
    copyBar.append(copyButton, dismissButton);
    host.append(copyBar);
    // The bar offers to copy whatever is selected, by mouse or by finger.
    term.onSelectionChange(() => { copyBar.hidden = !term.hasSelection() || Boolean(selecting); });
    host.addEventListener("contextmenu", (event) => { if (selecting || term.hasSelection()) event.preventDefault(); });
    const type = (data) => {
      // A mirrored pane has no terminal to write to: what is typed goes to it
      // as text and named keys instead (mirror-input.js).
      if (!paneId && mirrored && onMirrorInput) {
        onViewMoved();
        onMirrorInput(mirrored, data);
        return;
      }
      // A mirror without onMirrorInput is read-only to keystrokes, and a held pane says so itself.
      if (!paneId || held || mirrored) return;
      // Not attached yet, or again after a reconnect: the typing goes nowhere, and is said to.
      if (!ready) {
        setState({ dropped: true });
        return;
      }
      onViewMoved();
      // A socket that dropped has not told this pane yet: say the typing was lost.
      if (!connection.ptyInput(paneId, data)) {
        ready = false;
        setState({ dropped: true });
      }
    };
    term.onData(type);
    term.onBinary(type);
    term.onResize(({ cols, rows }) => {
      // A grid taken from the page that sets the size is not this page's wish.
      if (disposed || !owner) return;
      clearTimeout(resizeTimer);
      // The size belongs to the pane shown when it changed, never to the next one.
      const resized = paneId;
      resizeTimer = setTimeout(() => { if (!disposed && resized && resized === paneId) connection.resize(resized, cols, rows); }, resizeDelay);
    });
    // A finger drag scrolls herdr's history: it becomes the wheel that herdr
    // reads, one notch per three lines the finger travels, gliding on after a
    // flick. Two fingers pinch the font size, kept once they lift.
    let touchX = 0;
    scroller = createTouchScroller({
      step: () => {
        const screen = term.element?.querySelector(".xterm-screen");
        const lineHeight = screen && term.rows ? screen.offsetHeight / term.rows : 16;
        return lineHeight * LINES_PER_NOTCH;
      },
      emit: (direction) => wheelNotch(direction, touchX),
    });
    let pinch = null;
    // A held finger selects: from the cell it was held on to the one under it.
    let pressAt = null;
    const cellUnder = (x, y) => {
      const screen = term.element?.querySelector(".xterm-screen");
      if (!screen) return { col: 0, row: term.buffer.active.viewportY };
      const cell = cellAt(screen.getBoundingClientRect(), term.cols, term.rows, x, y);
      return { col: cell.col, row: cell.row + term.buffer.active.viewportY };
    };
    const selectTo = (point) => {
      const run = selectionRun(selecting.anchor, point, term.cols);
      term.select(run.col, run.row, run.length);
    };
    const spread = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    // A touch's later events go to the element it began on. Scrolling redraws
    // the rows, so that row leaves the page; events aimed at it then reach
    // nothing above it, not even the window. They are followed on it instead.
    const followed = new WeakSet();
    const follow = (target) => {
      if (!target || followed.has(target)) return;
      followed.add(target);
      target.addEventListener("touchmove", onMove, { passive: false });
      target.addEventListener("touchend", endTouch, { passive: true });
      target.addEventListener("touchcancel", endTouch, { passive: true });
    };
    host.addEventListener("touchstart", (event) => {
      // The copy bar's buttons take their own taps.
      if (copyBar.contains(event.target)) return;
      follow(event.target);
      cancelPress();
      if (event.touches.length === 1) {
        // A tap elsewhere lets go of what was selected.
        if (term.hasSelection()) term.clearSelection();
        touchX = event.touches[0].clientX;
        scroller.start(event.touches[0].clientY);
        pressAt = { x: event.touches[0].clientX, y: event.touches[0].clientY };
        pressTimer = setTimeout(() => {
          pressTimer = null;
          if (disposed) return;
          scroller.cancel();
          selecting = { anchor: cellUnder(pressAt.x, pressAt.y) };
          selectTo(selecting.anchor);
          navigator.vibrate?.(10);
        }, LONG_PRESS_MS);
      } else {
        scroller.cancel();
        selecting = null;
      }
      if (event.touches.length === 2 && spread(event.touches) > 0) {
        pinch = { distance: spread(event.touches), start: term.options.fontSize, size: term.options.fontSize };
      }
    }, { capture: true, passive: true });
    function onMove(event) {
      if (pinch && event.touches.length === 2) {
        event.preventDefault();
        const size = Math.round(Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, pinch.start * spread(event.touches) / pinch.distance)));
        if (size !== pinch.size) {
          pinch.size = size;
          term.options.fontSize = size;
          fitNow();
        }
        return;
      }
      if (event.touches.length !== 1) return;
      event.preventDefault();
      const touch = event.touches[0];
      if (selecting) {
        selectTo(cellUnder(touch.clientX, touch.clientY));
        return;
      }
      if (pressTimer && Math.hypot(touch.clientX - pressAt.x, touch.clientY - pressAt.y) > LONG_PRESS_SLOP_PX) cancelPress();
      touchX = touch.clientX;
      scroller.move(touch.clientY);
    }
    function endTouch(event) {
      cancelPress();
      if (selecting && event.touches.length === 0) {
        selecting = null;
        copyBar.hidden = !term.hasSelection();
        return;
      }
      if (event.type === "touchcancel") scroller.cancel();
      else if (event.touches.length === 0) scroller.end();
      if (pinch && event.touches.length < 2) {
        if (pinch.size !== pinch.start) onFontSizeChange(pinch.size);
        pinch = null;
      }
    }
    sizeWatch = new ResizeObserver(() => { if (!disposed && !host.hidden) { fitNow(); useWebgl(); } });
    sizeWatch.observe(host);
    host.dataset.terminalRenderer = "dom";
    host.ownerDocument.addEventListener("visibilitychange", onVisibility);
    term.element?.addEventListener("webglcontextlost", onContextLost, true);
  }

  // Draws with WebGL when it may, from the first time the terminal is shown
  // at a size (a renderer made for a hidden frame measures nothing). Anything
  // that stops it leaves the DOM renderer xterm made in open() drawing.
  function useWebgl() {
    if (disposed || !term || webgl || webglBroken || renderer === "dom" || typeof WebglAddon !== "function") return;
    if (webglLosses >= MAX_WEBGL_LOSSES || webglRetry !== null) return;
    if (host.hidden || host.clientWidth === 0 || host.clientHeight === 0 || host.ownerDocument.hidden) return;
    if (webglTerminals >= MAX_WEBGL_TERMINALS) { webglWaiting.add(useWebgl); return; }
    webglWaiting.delete(useWebgl);
    let addon = null;
    const screen = term.element?.querySelector(".xterm-screen");
    const canvases = new Set(screen?.querySelectorAll("canvas") ?? []);
    try {
      addon = new WebglAddon();
      term.loadAddon(addon);
    } catch (error) {
      webglBroken = true;
      try { addon?.dispose(); } catch {}
      // The addon adds its link layer's canvas before it finds no WebGL2, and
      // leaves it there: it goes too.
      for (const canvas of screen?.querySelectorAll("canvas") ?? []) if (!canvases.has(canvas)) canvas.remove();
      console.warn(`The terminal draws with the DOM: WebGL could not start (${error?.message ?? error}).`);
      return;
    }
    webgl = addon;
    webglTerminals += 1;
    host.dataset.terminalRenderer = "webgl";
    // The addon itself says so only after waiting 3 s for the context to come
    // back, with the screen blank meanwhile; onContextLost does not wait.
    addon.onContextLoss(() => loseWebgl(addon));
  }

  // The browser took the context away (seen by the canvas's
  // webglcontextlost, caught on its way down to the canvas).
  function onContextLost() {
    if (webgl) loseWebgl(webgl);
  }

  // A loss while the page is in the background (a phone reclaiming the GPU)
  // is not the renderer failing: WebGL starts again when the page is back.
  // Any other counts towards MAX_WEBGL_LOSSES.
  function loseWebgl(addon) {
    if (webgl !== addon) return;
    if (host.ownerDocument.hidden) { dropWebgl(); return; }
    webglLosses += 1;
    dropWebgl();
    if (webglLosses < MAX_WEBGL_LOSSES) {
      webglRetry = setTimeout(() => { webglRetry = null; useWebgl(); }, WEBGL_RETRY_MS);
    }
  }

  // A page that was in the background when WebGL was due (first shown, or
  // its retry) tries when it comes back.
  function onVisibility() {
    if (!host.ownerDocument.hidden) useWebgl();
  }

  // Back to the DOM renderer: disposing the addon has xterm make a new one,
  // which redraws the whole screen. A hidden terminal (a grid cell let go, a
  // pane put away) gives its WebGL context back this way too, so it does not
  // hold one of the page's MAX_WEBGL_TERMINALS; that is not a loss, and it
  // draws with WebGL again once shown.
  function dropWebgl() {
    if (!webgl) return;
    const addon = webgl;
    webgl = null;
    try { addon.dispose(); } catch (error) { console.warn("The WebGL renderer did not let go cleanly.", error); }
    if (!disposed) host.dataset.terminalRenderer = "dom";
    returnWebglContext();
  }

  // The links on screen now, and their underlines, redrawn once per frame at most.
  let screenLinks = [];
  let marks = null;
  // What the find bar looks for, marked wherever it shows on screen, and the
  // screen cell of herdr's current match, marked apart.
  let findMarks = null;
  let find = null;
  const linkScans = createScanScheduler(() => { if (!disposed) refreshLinks(); });
  function scheduleLinks() {
    if (disposed || !marks) return;
    linkScans.schedule();
  }
  // A resize or a new find query shows at once rather than on the next scan.
  function scheduleLinksNow() {
    if (disposed || !marks) return;
    linkScans.flush();
  }

  function refreshLinks() {
    if (!term || !marks) return;
    const buffer = term.buffer.active;
    const rows = [];
    for (let y = 0; y < term.rows; y += 1) {
      const line = buffer.getLine(buffer.viewportY + y);
      rows.push(line ? rowText(line, term.cols) : { text: "", cells: [term.cols] });
    }
    screenLinks = findScreenLinks(rows, { isLinkablePath });
    const screen = marks.parentElement;
    // xterm already measured the cell; asking the screen's size instead
    // forces a layout on every scan.
    const cell = term._core?._renderService?.dimensions?.css?.cell;
    const cellWidth = cell?.width > 0 ? cell.width : screen ? screen.offsetWidth / term.cols : 0;
    const cellHeight = cell?.height > 0 ? cell.height : screen ? screen.offsetHeight / term.rows : 0;
    findMarks.replaceChildren(...(find ? findOccurrences(rows, find.query, find.current) : []).map((found) => {
      const mark = findMarks.ownerDocument.createElement("span");
      if (found.current) mark.className = "is-current";
      mark.style.left = `${found.start * cellWidth}px`;
      mark.style.top = `${found.row * cellHeight}px`;
      mark.style.width = `${(found.end - found.start) * cellWidth}px`;
      mark.style.height = `${cellHeight}px`;
      return mark;
    }));
    marks.replaceChildren(...screenLinks.flatMap((link) => link.segments.map((segment) => {
      const mark = marks.ownerDocument.createElement("span");
      mark.style.left = `${segment.start * cellWidth}px`;
      mark.style.top = `${(segment.row + 1) * cellHeight - 2}px`;
      mark.style.width = `${(segment.end - segment.start) * cellWidth}px`;
      return mark;
    })));
  }

  // The size this page's frame would hold.
  function wantedSize() {
    const proposed = fit.proposeDimensions();
    return proposed && proposed.cols > 0 && proposed.rows > 0
      ? { cols: Math.max(minCols, proposed.cols), rows: Math.max(minRows, proposed.rows) }
      : { cols: term.cols, rows: term.rows };
  }

  // Sizes the terminal to its frame, no smaller than its least size.
  function fitOwned() {
    const proposed = fit.proposeDimensions();
    if (!proposed || (proposed.cols >= minCols && proposed.rows >= minRows)) { fit.fit(); return; }
    const { cols, rows } = wantedSize();
    if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
  }

  function fitNow() {
    if (disposed || !term || host.hidden || host.clientWidth === 0 || host.clientHeight === 0) return;
    // A phone keyboard only covers the screen for a while: the pane keeps its
    // size, so herdr and every other screen on it are not resized each time.
    if (keyboardOpen) return;
    fullHeight = host.clientHeight;
    if (keepSize) { fitFont(); return; }
    if (owner) { fitOwned(); return; }
    // Not this page's grid to change: it only says what it would want, for
    // when it takes the size over by typing.
    const { cols, rows } = wantedSize();
    clearTimeout(resizeTimer);
    const resized = paneId;
    resizeTimer = setTimeout(() => { if (!disposed && resized && resized === paneId) connection.resize(resized, cols, rows); }, resizeDelay);
  }

  // A keepSize terminal keeps the pane's columns and rows and scales its font
  // so they fill the frame, never past the font size it was made with.
  let fitFrame = null;
  // Below this a pane's text is no longer worth drawing.
  const MIN_CELL_FONT_SIZE = 4;
  // The room and the most font it last settled for: a change starts again
  // from that most, rather than growing by the screen's proportions. A row is
  // a whole number of device pixels tall, so two font steps can draw rows
  // the same height (16px and 16.5px both 24px): grown by proportion, a
  // terminal one step down saw no room and stayed there, a strip short of
  // the board the grid had sized for the larger font.
  let settledFor = null;
  function fitFont() {
    if (disposed || fitFrame !== null) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      if (disposed) return;
      const screen = term?.element?.querySelector(".xterm-screen");
      if (!screen || host.hidden || !screen.offsetWidth || !screen.offsetHeight) return;
      const style = getComputedStyle(term.element);
      const roomX = host.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const roomY = host.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const room = `${roomX}x${roomY}@${fontSize}`;
      if (room !== settledFor && term.options.fontSize !== fontSize) {
        settledFor = room;
        term.options.fontSize = fontSize;
        fitFont();
        return;
      }
      settledFor = room;
      const current = term.options.fontSize;
      const scale = Math.min(roomX / screen.offsetWidth, roomY / screen.offsetHeight);
      const next = Math.max(MIN_CELL_FONT_SIZE, Math.min(fontSize, Math.floor(current * scale * 2) / 2));
      if (Math.abs(next - current) >= 0.5) {
        term.options.fontSize = next;
        // A changed font measures again: one more pass settles on the size.
        fitFont();
      }
    });
  }

  function setState(next) {
    onStateChange({ paneId, held, ready, ...next });
  }

  connection.onAttach((message) => {
    if (disposed || message.pane_id !== paneId) return;
    switch (message.type) {
      case "pty-data": {
        const stream = generation;
        writesInFlight += 1;
        term.write(message.data, () => {
          writesInFlight -= 1;
          if (stream === generation) drawn = true;
          // Drawn after the page moved on to another pane or socket: that credit is not owed.
          if (message.flow && stream === generation) connection.acknowledge(message.pane_id, message.flow.stream_id, message.flow.offset);
        });
        break;
      }
      case "input-ready":
        ready = message.ready !== false;
        setState({});
        break;
      case "attach-held":
        held = true;
        setState({});
        break;
      case "attach-resumed":
        held = false;
        setState({});
        break;
      case "pane-geometry":
        owner = !keepSize && message.owner !== false;
        host.classList.toggle("is-adopted", !owner);
        if (owner) fitNow();
        else if (term.cols !== message.cols || term.rows !== message.rows) term.resize(message.cols, message.rows);
        if (keepSize) { host.classList.remove("is-adopted"); fitFont(); }
        break;
      case "attach-unavailable":
      case "attach-error":
        fallBack(message.code === "attach_unsupported" ? Infinity : Date.now() + RETRY_ATTACH_MS,
          { code: message.code ?? "attach_failed", message: message.message ?? "" });
        break;
      // Typing that arrived while the attach was not ready never reached the pane.
      case "pty-input-dropped":
        setState({ dropped: true });
        break;
      // herdr ended the attach: the pane is mirrored meanwhile.
      case "pty-exit":
        fallBack(Date.now() + RETRY_ATTACH_MS, { code: "ended", message: "" });
        break;
      default:
        break;
    }
  });
  // A new socket has none of this page's attachments: ask again with a clean screen.
  connection.onReconnect(() => {
    if (disposed || !paneId) return;
    ready = false;
    held = false;
    clearScreen();
    attachCurrent();
    setState({});
  });

  // Each pane shown, and each socket, is a new stream. xterm writes in order,
  // so a full reset (RIS) queued behind writes still in flight clears what
  // they draw too, and the new stream starts on a clean screen.
  let generation = 0;
  function clearScreen() {
    generation += 1;
    drawn = false;
    cancelPress();
    selecting = null;
    term?.clearSelection();
    term?.write("\x1bc");
  }

  // The clipboard API needs a secure page; over plain HTTP the older copy
  // command still works from a tap. `onCopy(ok)` hears how it went.
  async function copySelection() {
    const text = term.getSelection();
    term.clearSelection();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      onCopy(true);
      return;
    } catch {}
    const scratch = host.ownerDocument.createElement("textarea");
    scratch.value = text;
    scratch.setAttribute("readonly", "");
    scratch.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
    host.ownerDocument.body.append(scratch);
    scratch.select();
    let ok = false;
    try { ok = host.ownerDocument.execCommand("copy"); } catch {}
    scratch.remove();
    onCopy(ok);
  }

  function attachCurrent() {
    if (disposed) return;
    const size = wantedSize();
    if (owner) fitOwned();
    connection.attach(paneId, keepSize ? { ...size, keepSize: true } : size);
  }

  // A pane that failed for now is tried again once its wait is over, even if
  // nothing else on the page asks for it.
  // One wait per pane: Reconnect on one, or another failing, leaves the
  // others' own retries alone.
  const retryTimers = new Map();
  function fallBack(until, problem) {
    const failed = paneId;
    unavailable.set(failed, until);
    stop();
    onFallback(failed, { ...problem, retryAt: until });
    clearTimeout(retryTimers.get(failed));
    retryTimers.delete(failed);
    if (Number.isFinite(until)) {
      retryTimers.set(failed, setTimeout(() => { retryTimers.delete(failed); if (!disposed) onRetry(failed); }, Math.max(0, until - Date.now()) + 50));
    }
  }

  function drawFrame(frame) {
    heldFrame = frame;
    drawHeldFrame();
  }

  function drawHeldFrame() {
    if (disposed || heldFrame === null || drawingFrame || !atBottom()) return;
    const frame = heldFrame;
    heldFrame = null;
    drawingFrame = true;
    const stream = generation;
    writesInFlight += 1;
    term.write(frame, () => {
      writesInFlight -= 1;
      if (stream === generation) drawn = true;
      drawingFrame = false;
      if (mirrored) drawHeldFrame();
    });
  }

  function atBottom() {
    const buffer = term.buffer.active;
    return buffer.viewportY >= buffer.baseY;
  }

  // One notch of the wheel that herdr reads as a scroll of its history.
  function wheelNotch(direction, clientX = host.getBoundingClientRect().left + 20) {
    (term.element ?? host).dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, deltaY: direction * 100, clientX, clientY: host.getBoundingClientRect().top + 20,
    }));
  }

  // `keepRenderer`: the terminal is let go next, with its renderer.
  function stop({ keepRenderer = false } = {}) {
    clearTimeout(resizeTimer);
    cancelPress();
    scroller?.cancel();
    if (paneId) connection.detach(paneId);
    paneId = null;
    ready = false;
    held = false;
    host.hidden = true;
    if (!keepRenderer) dropWebgl();
  }

  return {
    // Attaches `nextPaneId` here; false when it cannot now, and the page
    // mirrors it instead.
    show(nextPaneId) {
      if (disposed) return false;
      if (!nextPaneId || (unavailable.get(nextPaneId) ?? 0) > Date.now()) {
        if (paneId) stop();
        if (!nextPaneId && mirrored) { mirrored = null; host.hidden = true; dropWebgl(); }
        return false;
      }
      mirrored = null;
      heldFrame = null;
      // Back from the background, the socket was closed: connect it again.
      if (nextPaneId === paneId) { connection.resume(); useWebgl(); return true; }
      if (!term) create();
      // herdr owns the scrollback of an attached pane.
      term.options.scrollback = 0;
      clearTimeout(resizeTimer);
      scroller?.cancel();
      if (paneId) connection.detach(paneId);
      paneId = nextPaneId;
      ready = false;
      held = false;
      owner = !keepSize;
      host.classList.remove("is-adopted");
      host.hidden = false;
      clearScreen();
      setState({});
      attachCurrent();
      useWebgl();
      return true;
    },
    // Draws `text` as the whole screen of a pane that is not attached.
    // Read-only: keystrokes in the terminal go nowhere, and the page's
    // composer sends text to the pane instead.
    mirror(nextPaneId, text) {
      if (disposed || !nextPaneId || nextPaneId === paneId) return false;
      if (paneId) stop();
      if (!term) create();
      if (mirrored !== nextPaneId) {
        mirrored = nextPaneId;
        heldFrame = null;
        clearScreen();
        term.options.scrollback = MIRROR_SCROLLBACK;
      }
      // A mirror has no other page sizing it: it fits its own frame, even when
      // the attach before it was following another page's grid.
      owner = true;
      host.classList.remove("is-adopted");
      host.hidden = false;
      fitNow();
      useWebgl();
      // A reader scrolled up keeps their place; the newest frame waits.
      drawFrame(mirrorFrame(text));
      return true;
    },
    takeOver() { if (paneId && held) connection.takeOver(paneId); },
    // Reconnect pressed on a pane that failed to attach: its wait is skipped,
    // and the page is asked to show it again now.
    retryNow(failed) {
      if (disposed || !failed || !unavailable.has(failed)) return false;
      unavailable.delete(failed);
      clearTimeout(retryTimers.get(failed));
      retryTimers.delete(failed);
      onRetry(failed);
      return true;
    },
    // A keepSize terminal takes `size` as the most its font grows to, and
    // fits down from there.
    setFontSize(size) {
      if (keepSize) fontSize = size;
      if (disposed || !term) return;
      term.options.fontSize = size;
      fitNow();
    },
    // The font the terminal is drawn at now (a keepSize one may have fitted
    // itself below the most it grows to) and its columns and rows; null
    // before it has a terminal.
    get drawn() { return term && !disposed ? { fontSize: term.options.fontSize, cols: term.cols, rows: term.rows } : null; },
    // What draws the terminal now: "webgl", "dom", or null before it has one.
    get renderer() { return term && !disposed ? (webgl ? "webgl" : "dom") : null; },
    // The last lines of the screen that hold text, for the page to tell whether
    // a program asks for a password. `paneId` is the pane the screen belongs
    // to, and `fresh` is false whenever the text cannot be trusted to be that
    // pane's current screen: no terminal yet, parked, the first frame of a new
    // stream not drawn, or a frame held back because the reader scrolled up.
    screenText(lines = 8) {
      const shown = paneId ?? mirrored ?? null;
      if (!term) return { paneId: shown, text: "", cols: 0, fresh: false };
      const buffer = term.buffer.active;
      const rows = [];
      for (let y = buffer.baseY; y < buffer.baseY + term.rows; y += 1) rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
      while (rows.length && rows.at(-1).trim() === "") rows.pop();
      // output still being drawn may be the prompt itself: not yet the screen
      const fresh = shown !== null && !host.hidden && drawn && heldFrame === null && !drawingFrame && writesInFlight === 0 && atBottom();
      return { paneId: shown, text: rows.slice(-lines).join("\n"), cols: term.cols, fresh };
    },
    // Fits again once the terminal is shown (the Terminal lens, with the key bar back).
    refit() { fitNow(); useWebgl(); },
    // Marks `query` where it shows, and the match at `current` ({ row, col }
    // on screen) apart; null clears the marks.
    setFind(next) {
      find = next && next.query ? { query: next.query, current: next.current ?? null } : null;
      scheduleLinksNow();
    },
    focus() { term?.focus(); },
    // Lets the pane go and frees the terminal for good (a grid cell that left).
    // Everything of this page's is cancelled, and so is xterm's own queued
    // work (see disposeTerminal).
    dispose() {
      if (disposed) return;
      if (paneId) stop({ keepRenderer: true });
      host.ownerDocument.removeEventListener("visibilitychange", onVisibility);
      disposed = true;
      clearTimeout(resizeTimer);
      cancelPress();
      scroller?.cancel();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      if (fitFrame !== null) cancelAnimationFrame(fitFrame);
      linkScans.cancel();
      fitFrame = null;
      sizeWatch?.disconnect();
      sizeWatch = null;
      heldFrame = null;
      mirrored = null;
      // Writes still queued in xterm answer for a stream that is over.
      generation += 1;
      clearTimeout(webglRetry);
      webglRetry = null;
      // xterm disposes the addon with the terminal; only this page's count of it goes here.
      webglWaiting.delete(useWebgl);
      if (webgl) { webgl = null; returnWebglContext(); }
      disposeTerminal(term);
      term = null;
      fit = null;
    },
    // While a phone keyboard is up the terminal does not fit to the smaller
    // frame; it shows its foot instead, and fits again once the keyboard goes.
    setKeyboardOpen(open) {
      // Never fitted (hidden until now): there is no size to keep yet.
      if (open && fullHeight === 0) open = false;
      if (open === keyboardOpen) return;
      keyboardOpen = open;
      if (open) host.style.setProperty("--terminal-full-height", `${fullHeight}px`);
      else host.style.removeProperty("--terminal-full-height");
      host.classList.toggle("is-keyboard-open", open);
      if (!open) fitNow();
    },
    // Brings the viewport to the newest output: a mirror's own scrollback, and
    // any frame it held back meanwhile. True when a pane is attached (herdr's
    // view of it is the server's to move).
    scrollToBottom() {
      if (!term || host.hidden) return false;
      term.scrollToBottom();
      drawHeldFrame();
      return Boolean(paneId);
    },
    // Scrolls herdr's history of the attached pane by a screen, up for -1.
    // False when no pane is attached: a mirror shows its current screen only.
    scrollPage(direction) {
      if (!term || host.hidden || !paneId) return false;
      const notches = Math.max(1, Math.round((term.rows - 1) / LINES_PER_NOTCH));
      for (let notch = 0; notch < notches; notch += 1) wheelNotch(direction);
      return true;
    },
  };
}
