// The panes of one split tab, laid out the way Herdr has them: the wide-screen
// grid (every pane a live terminal in its own cell) and the phone's small map
// of the same layout. Herdr's `pane layout` gives each pane a rect in cells;
// both views place a pane at its share of the tab's area, whatever the count.
import { createAttachedTerminal } from "./xterm-terminal.js?v=1.4.75";
import { terminalConnection } from "./terminal-connection.js?v=1.4.75";
import { sendMirrorInput } from "./mirror-input.js?v=1.4.75";
import { HISTORY_PAGE_LINES } from "./ui-model.js?v=1.4.75";
import { MOUSE_DRAG_SLOP, dropPreview, dropSide } from "./sidebar-drag.js?v=1.4.75";
import { adjustedGridFont, normalizedGridFont } from "./terminal-preference.js?v=1.4.75";
import { CHAT_CELL_TOO_SMALL, cellLens, chatCellRoomy, chatPressTakesComposer } from "./lens-preference.js?v=1.4.75";

// A cell smaller than this (in Herdr's cells, or for a cell that sizes its
// pane, in its own at the terminal font) is too small to read: it shows the
// pane's name until it is focused, rather than a terminal nobody can use. A
// cell that sizes its pane never sizes it smaller than this either.
export const MIN_ATTACH_COLS = 10;
export const MIN_ATTACH_ROWS = 3;

// What a cell takes around its terminal's screen, in px, inside its frame:
// its border, its header (--control-h-md) and the terminal's padding
// (styles.css, .pane-grid-cell).
const CELL_CHROME_X = 2 + 8;
const CELL_CHROME_Y = 2 + 36 + 6;

// How many columns and rows a cell of `width` by `height` px (its frame)
// holds for a font whose character is `charWidth` by `charHeight`.
export function cellCapacity({ width, height, charWidth, charHeight, dpr = 1 }) {
  if (!(charWidth > 0) || !(charHeight > 0)) return { cols: 0, rows: 0 };
  return {
    cols: Math.max(0, Math.floor((width - CELL_CHROME_X) / charWidth)),
    rows: Math.max(0, Math.floor((height - CELL_CHROME_Y) / (Math.ceil(charHeight * dpr) / dpr))),
  };
}

// A cell that sizes its pane tells the pane its size once the cell has kept
// still this long: a sidebar dragged wider, or a window resized, sends each
// pane one size at the end rather than one per frame.
export const FIT_RESIZE_DELAY_MS = 250;

// Herdr answers with its own ids (`wM:p1`); the page's are scoped by session
// (`hs_…~wM:p1`). The part after the last `~` is the same in both.
const localId = (id) => String(id ?? "").split("~").pop();

// Where each of `paneIds` sits, as fractions of the tab ({ left, top, width,
// height } in 0..1) with its size in Herdr's cells ({ cols, rows }).
// `zoomedPaneId` is the pane a zoomed tab shows alone. Without a layout (not
// read yet, an older server, or one that failed) the panes share an even grid;
// panes the layout does not have yet are left out until it is read again.
export function gridCells(layout, paneIds) {
  const byLocal = new Map(paneIds.map((id) => [localId(id), id]));
  const listed = Array.isArray(layout?.panes)
    ? layout.panes.filter((item) => byLocal.has(localId(item?.pane_id)) && item.rect)
    : [];
  if (listed.length === 0) {
    const columns = Math.max(1, Math.ceil(Math.sqrt(paneIds.length)));
    const rows = Math.max(1, Math.ceil(paneIds.length / columns));
    return {
      zoomedPaneId: null,
      area: null,
      cells: paneIds.map((paneId, index) => ({
        paneId,
        left: (index % columns) / columns,
        top: Math.floor(index / columns) / rows,
        width: 1 / columns,
        height: 1 / rows,
        cols: Infinity,
        rows: Infinity,
      })),
    };
  }
  const area = layout.area && layout.area.width > 0 && layout.area.height > 0
    ? layout.area
    : {
      x: 0,
      y: 0,
      width: Math.max(...listed.map(({ rect }) => rect.x + rect.width)),
      height: Math.max(...listed.map(({ rect }) => rect.y + rect.height)),
    };
  const cells = listed.map(({ pane_id: id, rect }) => ({
    paneId: byLocal.get(localId(id)),
    left: (rect.x - (area.x ?? 0)) / area.width,
    top: (rect.y - (area.y ?? 0)) / area.height,
    width: rect.width / area.width,
    height: rect.height / area.height,
    cols: rect.width,
    rows: rect.height,
  }));
  const zoomedPaneId = layout.zoomed === true ? byLocal.get(localId(layout.focused_pane_id)) ?? null : null;
  return { zoomedPaneId, area, cells };
}

// Fractions closer than this are the same edge.
const DIRECTION_EPSILON = 1e-6;

// The cell next to `fromPaneId`'s toward `direction` ("left", "right", "up",
// "down"), for Alt+arrow between the cells on screen. `cells` are
// { paneId, box } with box fractions as gridCells gives them. A cell lies that
// way when it starts at or past the near edge; of those, one sharing some of
// the row (or column) wins over one that does not, then the nearest, then
// the one sharing the most, then the one whose middle is closest. No wrap:
// null at the edge.
export function cellInDirection(cells, fromPaneId, direction) {
  const from = cells.find((cell) => cell.paneId === fromPaneId)?.box;
  if (!from) return null;
  const horizontal = direction === "left" || direction === "right";
  if (!horizontal && direction !== "up" && direction !== "down") return null;
  const span = (box) => horizontal
    ? { start: box.top, end: box.top + box.height }
    : { start: box.left, end: box.left + box.width };
  const reach = span(from);
  const middle = (reach.start + reach.end) / 2;
  let best = null;
  for (const { paneId, box } of cells) {
    if (paneId === fromPaneId || !box) continue;
    const gap = direction === "right" ? box.left - (from.left + from.width)
      : direction === "left" ? from.left - (box.left + box.width)
        : direction === "down" ? box.top - (from.top + from.height)
          : from.top - (box.top + box.height);
    if (gap < -DIRECTION_EPSILON) continue;
    const other = span(box);
    const overlap = Math.min(reach.end, other.end) - Math.max(reach.start, other.start);
    const score = [overlap > DIRECTION_EPSILON ? 0 : 1, Math.max(0, gap), -overlap, Math.abs((other.start + other.end) / 2 - middle)];
    if (!best || scoresBefore(score, best.score)) best = { paneId, score };
  }
  return best?.paneId ?? null;
}

// Whether `score` ranks ahead of `than`, compared item by item.
function scoresBefore(score, than) {
  for (let index = 0; index < score.length; index += 1) {
    if (Math.abs(score[index] - than[index]) > DIRECTION_EPSILON) return score[index] < than[index];
  }
  return false;
}

// A cell dragged by its header onto another cell: within this share of the
// other's width (or height) of an edge it goes next to that cell on that side;
// the middle (the rest, about 40% each way) swaps the two.
export const REARRANGE_EDGE_BAND = 0.3;

// What a cell dropped at (x, y) on a cell whose screen box is `box` does:
// { kind: "swap", preview } in the middle, { kind: "side", side, preview }
// near an edge (the half of `box` it would take), null outside `box`.
export function rearrangeDrop(box, x, y) {
  if (!box || !(box.width > 0) || !(box.height > 0)) return null;
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  if (x < box.left || x > right || y < box.top || y > bottom) return null;
  const edges = { left: box.left, top: box.top, width: box.width, height: box.height, right, bottom };
  const side = dropSide(edges, x, y, REARRANGE_EDGE_BAND);
  if (side) return { kind: "side", side, preview: dropPreview(edges, side) };
  return { kind: "swap", preview: { left: box.left, top: box.top, width: box.width, height: box.height } };
}

// The size xterm draws a screen of `cols` by `rows` at, for a font whose
// character is `charWidth` by `charHeight` (as xterm measures it: the width
// of a W, the font's ascent and descent): a cell is that width and that
// height rounded up to device pixels, the screen all its cells rounded to
// whole CSS pixels (xterm's renderer at a line height of 1, no letter spacing).
export function screenSize({ charWidth, charHeight, cols, rows, dpr = 1 }) {
  return {
    width: Math.round((charWidth * dpr * cols) / dpr),
    height: Math.round((Math.ceil(charHeight * dpr) * rows) / dpr),
  };
}

// The font every cell of a Herdr grid shares and the board that holds them
// with nothing to spare. A cell keeps its pane's columns and rows, so the
// board takes the shape of Herdr's tab in this font, not the stage's.
// `room` is the most the board can be ({ width, height } px); each of `cells`
// is its share of the board ({ width, height } in 0..1), its terminal's
// `cols` and `rows`, and the px it takes beside its screen (`extraX`,
// `extraY`: header, borders, padding). `metrics(font)` is a character's size
// at a font ({ charWidth, charHeight }). Fonts go in steps of `step` from
// `maxFont` down; the answer is the largest that fits (at `minFont` the board
// is cut to the room), null when no cell has a terminal yet.
export function letterbox({ room, cells, metrics, dpr = 1, maxFont, minFont = 4, step = 0.5 }) {
  const shaped = cells.filter((cell) => cell.width > 0 && cell.height > 0 && cell.cols > 0 && cell.rows > 0);
  if (shaped.length === 0 || !(room?.width > 0) || !(room?.height > 0)) return null;
  const boardAt = (font) => {
    const character = metrics(font);
    let width = 0;
    let height = 0;
    for (const cell of shaped) {
      const screen = screenSize({ ...character, cols: cell.cols, rows: cell.rows, dpr });
      width = Math.max(width, (screen.width + cell.extraX) / cell.width);
      height = Math.max(height, (screen.height + cell.extraY) / cell.height);
    }
    // A pixel to spare: a cell's frame is measured in whole pixels.
    return { width: Math.ceil(width) + 1, height: Math.ceil(height) + 1 };
  };
  for (let font = maxFont; font > minFont; font = Math.ceil(font / step) * step - step) {
    const board = boardAt(font);
    if (board.width <= room.width && board.height <= room.height) return { font, ...board };
  }
  const board = boardAt(minFont);
  return { font: minFont, width: Math.min(board.width, room.width), height: Math.min(board.height, room.height) };
}

// A character's size in `family` at each font, measured as xterm measures it
// (the width of a W, the font's ascent and descent), remembered per font.
function characterMetrics(family) {
  const known = new Map();
  let context = null;
  return (font) => {
    if (known.has(font)) return known.get(font);
    context ??= (typeof OffscreenCanvas === "function" ? new OffscreenCanvas(10, 10) : document.createElement("canvas")).getContext("2d");
    context.font = `${font}px ${family}`;
    const measured = context.measureText("W");
    const size = { charWidth: measured.width, charHeight: measured.fontBoundingBoxAscent + measured.fontBoundingBoxDescent };
    known.set(font, size);
    return size;
  };
}

// How a cell moved between two layouts, as the transform that puts it back
// where it was ({ x, y, scaleX, scaleY } from its new box's top left), or
// null when it is where it was.
export function flipDelta(before, after) {
  if (!before || !after || !(after.width > 0) || !(after.height > 0)) return null;
  const delta = {
    x: before.left - after.left,
    y: before.top - after.top,
    scaleX: before.width / after.width,
    scaleY: before.height / after.height,
  };
  const still = Math.abs(delta.x) < 0.5 && Math.abs(delta.y) < 0.5 &&
    Math.abs(before.width - after.width) < 0.5 && Math.abs(before.height - after.height) < 0.5;
  return still ? null : delta;
}

// The most a Herdr grid's font grows to: the board fills the stage as far as
// this, whatever the font chosen for a single pane.
export const GRID_MAX_FONT = 32;

// How long a layout change takes to slide into place.
export const LAYOUT_MOTION_MS = 200;
const LAYOUT_EASING = "cubic-bezier(0.2, 0, 0, 1)";

// A cell's header buttons: a press on them neither picks the cell up nor
// moves the typing.
const HEADER_CONTROLS = ".pane-grid-menu-slot, .pane-grid-expand, .pane-grid-lens";

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const EXPAND_ICON = "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5";
// The pane header's Chat and Terminal icons (index.html, #lens-chat and
// #lens-terminal), drawn on a 20px box.
const CHAT_ICON = [["path", { d: "M4 4.5h12a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3H4A1.5 1.5 0 0 1 2.5 13V6A1.5 1.5 0 0 1 4 4.5Z" }],
  ["path", { d: "M6.5 8.5h7M6.5 11h4.5" }]];
// A pane running wbs: its Chat button shows the WBS (#lens-chat's second icon).
const WBS_ICON = [["path", { d: "M3 5h8M6 10h9M9 15h8" }]];
// A pane running htop: its Chat button shows htop (#lens-chat's third icon).
const HTOP_ICON = [["path", { d: "M4 16V9M8 16V4M12 16V11M16 16V6" }]];
// What a cell's Chat button says for each view it shows.
const LENS_BUTTON_WORDS = Object.freeze({ chat: "Show the conversation", wbs: "Show the WBS", htop: "Show htop" });
const TERMINAL_ICON = [["rect", { x: "2.5", y: "3.5", width: "15", height: "13", rx: "1.5" }], ["path", { d: "m6 8 2.5 2L6 12M10.5 12.5h3.5" }]];

function icon(path, { box = "0 0 24 24", className = null } = {}) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", box);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) svg.setAttribute("class", className);
  for (const [tag, attributes] of Array.isArray(path) ? path : [["path", { d: path }]]) {
    const shape = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  return svg;
}

// The grid inside `host`. Each cell has a terminal socket of its own. With
// `fit` (setFit() changes it live) a Herdr grid adapts to this window the way
// Herdr adapts to its own: its cells, placed by Herdr's proportions, fill the
// stage, and each sizes its pane to itself at the terminal font (`fontSize`),
// as long as the grid is open (other screens on those panes see that size).
// Without it a cell attaches with keepSize: it shows the pane at Herdr's size
// and never resizes it, and the cells share the font their board fits.
// `panes` given to show() are { paneId, label, status, statusIcon, statusText }
// (and `offline` for a pane whose machine is away: its cell attaches no terminal),
// with the lens the pane opens in (`lens`, "chat" or "terminal"), whether it
// has a chat (`chatAvailable`), what its Chat button says (`chatTitle`) and
// the agent the chat reads (`chatAgent`). A cell shows its pane's chat in its
// own host when it has room (cellLens); its terminal stays attached under it,
// hidden, and keeps sizing the pane as before. `onLens(paneId, lens)` hears a
// cell's Chat or Terminal button, `onCellLens()` a cell's lens changed by its
// size alone (lensCells() answers them all);
// its `layout` is undefined while not read yet (the cells wait, unattached, so
// none attaches only to let go once Herdr's sizes are known) and null when it
// could not be read (the cells share an even grid and attach).
// `menuFor(pane, zoomed)` builds a cell's ⋯ menu; `onSelect(paneId)` hears a
// cell focused, `onExpand(paneId)` the cell opened alone, `onUnzoom(paneId)`
// the zoom undone, `onChatPress(paneId)` a click in a Chat cell that was not
// on one of its controls nor a text selection (the composer takes the typing).
// `manualFont` is the text size the user chose for a grid without `fit` (null:
// the largest that fits the stage); `onFontChange(manualFont)` hears it change.
// A grid with `fit` reads at `fontSize`, which a pinch on a cell changes
// through `terminalOptions.onFontSizeChange`.
// `mode: "view"` is this window's own view split (view-split.js) rather than a
// Herdr tab: the same cells, placed by the same math from its layoutRects,
// each header naming its pane's project too (`context`), and every tile a
// terminal (its rects are the browser's, never too small to read).
// `onRearrange({ paneId, targetPaneId, kind, side })` hears a cell dragged by
// its header onto another: kind "swap" (dropped in the other's middle) or
// "side" with the side of the other it goes to. A mouse drags once it moves a
// few pixels; Escape cancels. There is no dragging while a pane is zoomed,
// with fewer than two cells, or while `canRearrange()` says no.
export function createPaneGrid({ host, xterm, credentials, fontSize, menuFor, onSelect, onExpand, onUnzoom = () => {},
  onAuthenticationRequired = () => {}, terminalOptions = {}, mode = "herdr",
  onRearrange = null, canRearrange = () => true, manualFont = null, onFontChange = () => {}, fit = false,
  onLens = () => {}, onCellLens = () => {}, onChatPress = () => {} }) {
  const view = mode === "view";
  // Whether the cells size their panes to themselves: a view split's tiles
  // always do (they have no layout of Herdr's to keep).
  const sizing = () => view || fit;
  manualFont = view ? null : normalizedGridFont(manualFont);
  const root = element("div", view ? "pane-grid is-view" : "pane-grid");
  root.hidden = true;
  const zoomBar = element("div", "pane-grid-zoom");
  zoomBar.hidden = true;
  const zoomText = element("span", "pane-grid-zoom-text");
  const unzoom = element("button", "secondary-button pane-grid-unzoom", "Unzoom");
  unzoom.type = "button";
  zoomBar.append(zoomText, unzoom);
  const board = element("div", "pane-grid-board");
  root.append(zoomBar, board);
  // The view split is in the page only while it is shown: the page has one
  // Herdr grid to find, as before there was a view split.
  if (!view) host.append(root);
  let zoomedPaneId = null;
  // What setSlot put in a tile's place, if anything.
  let slot = null;
  unzoom.addEventListener("click", () => { if (zoomedPaneId) onUnzoom(zoomedPaneId); });

  // paneId -> { node, status, label, body, note, menuSlot, menuKey, terminal, connection, attached }
  const cells = new Map();
  let selected = null;
  // What show() last drew, so a call with nothing new leaves the cells alone.
  let drawnKey = null;
  // While paused (a hidden page, a sign-in asked for) the cells keep their
  // panes but no socket: resume() connects each again.
  let paused = false;

  // Dragging a cell by its header. `press` is a mouse held on a header that
  // has not moved far enough yet; `drag` the cell being carried, with the
  // label following the pointer and the drop it would make now (`target`).
  let press = null;
  let drag = null;
  const dropMark = element("div", "pane-drop-preview pane-grid-drop-preview");
  dropMark.setAttribute("aria-hidden", "true");
  const dropText = element("span", "pane-grid-drop-label");
  dropMark.append(dropText);

  const visibleCells = () => [...cells.values()].filter((cell) => !cell.node.hidden);

  // A Herdr grid's board (without `fit`) is the tab's shape in the cells'
  // shared font, centred in the stage: every cell is filled by its terminal.
  // Cells that size their panes to themselves fill the stage as they are, and
  // only see again which of them have room for a terminal.
  let boardFrame = null;
  let boardFont = null;
  // A character's size per font in the terminals' font family.
  let metrics = null;
  // While cells slide to a new layout nothing is fitted again: once, at the end.
  let moving = null;
  let fitWaiting = false;
  const sizeWatch = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleBoardFit()) : null;
  sizeWatch?.observe(root);
  // A cell grown or shrunk past the chat's room switches lens: looked at once
  // a frame, whatever made the stage change size.
  let lensFrame = null;
  const lensWatch = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    if (lensFrame !== null || root.hidden) return;
    lensFrame = requestAnimationFrame(() => {
      lensFrame = null;
      if (root.hidden) return;
      let changed = false;
      for (const cell of cells.values()) if (showLens(cell)) changed = true;
      if (changed) onCellLens();
    });
  }) : null;
  lensWatch?.observe(root);
  // A font that arrives late measures anew.
  document.fonts?.addEventListener?.("loadingdone", () => { metrics = null; scheduleBoardFit(); });

  function scheduleBoardFit() {
    if (view || boardFrame !== null) return;
    if (moving) { fitWaiting = true; return; }
    boardFrame = requestAnimationFrame(() => {
      boardFrame = null;
      fitBoard();
    });
  }

  // The grid's own text size applies to a Herdr grid of several cells that
  // keep their panes' sizes, not to cells that size their panes, a view
  // split's tiles or a zoomed pane (those read at the single pane's size).
  const adjustable = () => !sizing() && !root.hidden && !zoomedPaneId && !root.classList.contains("is-waiting") && boardFont !== null;

  function setManualFont(next) {
    next = normalizedGridFont(next);
    if (next === manualFont) return;
    manualFont = next;
    // A pinch resized the cell's terminal itself: the fit sets every cell anew.
    for (const cell of cells.values()) cell.font = null;
    if (boardFrame !== null) { cancelAnimationFrame(boardFrame); boardFrame = null; }
    fitBoard();
    onFontChange(manualFont);
  }

  function unfitBoard() {
    board.classList.remove("is-fitted");
    board.style.width = "";
    board.style.height = "";
  }

  function fitBoard() {
    if (fit && !view) {
      unfitBoard();
      boardFont = null;
      // The stage or the font changed: a cell may have room for a terminal now, or not any more.
      if (root.hidden) return;
      let changed = false;
      for (const cell of cells.values()) {
        settle(cell);
        if (showLens(cell)) changed = true;
      }
      if (changed) onCellLens();
      return;
    }
    if (view || root.hidden || root.classList.contains("is-waiting")) { unfitBoard(); return; }
    const style = getComputedStyle(board);
    const borderX = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const borderY = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const above = zoomBar.hidden ? 0 : zoomBar.offsetHeight + (parseFloat(getComputedStyle(root).rowGap) || 0);
    const room = { width: root.clientWidth - borderX, height: root.clientHeight - above - borderY };
    const shaped = [];
    for (const cell of visibleCells()) {
      const screen = cell.attached ? cell.body.querySelector(".xterm-screen") : null;
      // A sliver too small to read shapes nothing: it takes the font it fits.
      if (!screen || cell.body.hidden || !cell.roomy) continue;
      if (!cell.watched) { sizeWatch?.observe(screen); cell.watched = screen; }
      const drawn = cell.terminal.drawn;
      if (!drawn || !(screen.offsetWidth > 0)) continue;
      const padding = getComputedStyle(screen.closest(".xterm"));
      // The frame and the terminal's box in the same fractional px: clientWidth
      // rounds, and a chrome that moved with the cell's rounding (by up to a
      // pixel each way) made the fit flip between two fonts for ever.
      const frame = cell.node.getBoundingClientRect();
      const body = cell.body.getBoundingClientRect();
      shaped.push({
        width: cell.box.width,
        height: cell.box.height,
        cols: drawn.cols,
        rows: drawn.rows,
        extraX: frame.width - (body.width - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight)),
        extraY: frame.height - (body.height - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom)),
      });
    }
    metrics ??= characterMetrics(getComputedStyle(board).getPropertyValue("--mono").trim() || "monospace");
    const fitted = letterbox({ room, cells: shaped, metrics, dpr: window.devicePixelRatio || 1, maxFont: manualFont ?? GRID_MAX_FONT });
    if (!fitted) { unfitBoard(); return; }
    board.classList.add("is-fitted");
    board.style.width = `${fitted.width}px`;
    board.style.height = `${fitted.height}px`;
    boardFont = fitted.font;
    for (const cell of cells.values()) {
      if (cell.terminal && cell.font !== fitted.font) {
        cell.font = fitted.font;
        cell.terminal.setFontSize(fitted.font);
      }
    }
  }

  // Where each shown cell is on screen now, to slide from.
  function cellBoxes() {
    if (root.hidden || root.classList.contains("is-waiting")) return null;
    return new Map(visibleCells().map((cell) => [cell.paneId, cell.node.getBoundingClientRect()]));
  }

  const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  // Cells slide from where they were (`before`) to where they are now, new
  // ones fade in and `leaving` ones (copies left where they were) fade out.
  // They slide by a transform alone: a cell takes its new size at once, so no
  // terminal is resized frame by frame and a pane a cell sizes hears it once.
  function slide(before, leaving) {
    if (!before || reducedMotion() || typeof Element.prototype.animate !== "function") {
      for (const ghost of leaving) ghost.remove();
      return;
    }
    const timing = { duration: LAYOUT_MOTION_MS, easing: LAYOUT_EASING };
    const animations = [];
    for (const cell of visibleCells()) {
      const was = before.get(cell.paneId);
      if (!was) {
        animations.push(cell.node.animate([{ opacity: 0, transform: "scale(0.96)" }, { opacity: 1, transform: "none" }], timing));
        continue;
      }
      const delta = flipDelta(was, cell.node.getBoundingClientRect());
      if (!delta) continue;
      animations.push(cell.node.animate([
        { transform: `translate(${delta.x}px, ${delta.y}px) scale(${delta.scaleX}, ${delta.scaleY})` },
        { transform: "none" },
      ], timing));
    }
    for (const ghost of leaving) {
      const fade = ghost.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.96)" }], timing);
      fade.finished.catch(() => {}).finally(() => ghost.remove());
      animations.push(fade);
    }
    if (animations.length === 0) return;
    const run = Symbol("slide");
    moving = run;
    root.classList.add("is-moving");
    Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (moving !== run) return;
      moving = null;
      root.classList.remove("is-moving");
      if (fitWaiting) { fitWaiting = false; scheduleBoardFit(); }
    });
  }

  // Slides still running are cut short where they are.
  function stopSliding() {
    for (const node of board.children) for (const animation of node.getAnimations?.() ?? []) animation.finish();
    moving = null;
    root.classList.remove("is-moving");
  }
  const rearrangeable = () => Boolean(onRearrange) && !root.hidden && !zoomedPaneId &&
    !root.classList.contains("is-waiting") && visibleCells().length >= 2 && canRearrange() !== false;

  function setDropTarget(target) {
    drag.target = target;
    for (const cell of cells.values()) {
      cell.node.classList.toggle("is-swap-target", target?.kind === "swap" && target.paneId === cell.paneId);
    }
    dropMark.hidden = !target;
    if (!target) return;
    dropMark.dataset.kind = target.kind;
    if (target.side) dropMark.dataset.side = target.side;
    else delete dropMark.dataset.side;
    dropText.textContent = target.kind === "swap" ? "Swap" : "";
    dropText.hidden = target.kind !== "swap";
    dropMark.style.left = `${target.preview.left}px`;
    dropMark.style.top = `${target.preview.top}px`;
    dropMark.style.width = `${target.preview.width}px`;
    dropMark.style.height = `${target.preview.height}px`;
  }

  // The cell under the pointer and what a drop there would do; over the
  // dragged cell itself, or off the cells, nothing.
  function dropAt(x, y) {
    for (const cell of visibleCells()) {
      const box = cell.node.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
      if (cell === drag.cell) return null;
      const drop = rearrangeDrop(box, x, y);
      return drop ? { ...drop, paneId: cell.paneId } : null;
    }
    return null;
  }

  function followDrag(x, y) {
    drag.ghost.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y + 12)}px)`;
    setDropTarget(dropAt(x, y));
  }

  function beginDrag(event) {
    const { cell, pointerId } = press;
    press = null;
    if (!cell.node.isConnected || cells.get(cell.paneId) !== cell || !rearrangeable()) return;
    const ghost = element("div", "pane-grid-drag-ghost");
    ghost.setAttribute("aria-hidden", "true");
    ghost.append(element("span", cell.status.className, cell.status.textContent),
      element("span", "pane-grid-drag-ghost-label", cell.label.textContent));
    document.body.append(ghost, dropMark);
    dropMark.hidden = true;
    drag = { cell, pointerId, ghost, target: null };
    cell.node.classList.add("is-drag-source");
    root.classList.add("is-rearranging");
    document.body.classList.add("is-pane-rearranging");
    // The pointer stays the header's: the terminals it crosses see no
    // movement (no selection, no mouse reports to the program in them).
    try { cell.header.setPointerCapture(pointerId); } catch { /* the pointer may already be gone */ }
    followDrag(event.clientX, event.clientY);
  }

  // Ends a drag; `drop` makes the move the pointer is over, if any.
  function endDrag(drop) {
    if (!drag) return;
    const done = drag;
    drag = null;
    done.ghost.remove();
    dropMark.remove();
    done.cell.node.classList.remove("is-drag-source");
    for (const cell of cells.values()) cell.node.classList.remove("is-swap-target");
    root.classList.remove("is-rearranging");
    document.body.classList.remove("is-pane-rearranging");
    try { done.cell.header.releasePointerCapture(done.pointerId); } catch { /* already released */ }
    const target = drop ? done.target : null;
    if (!target || !cells.has(target.paneId) || !cells.has(done.cell.paneId)) return;
    onRearrange({ paneId: done.cell.paneId, targetPaneId: target.paneId, kind: target.kind, side: target.side ?? null });
  }

  if (onRearrange) {
    window.addEventListener("pointermove", (event) => {
      if (drag) {
        if (event.pointerId === drag.pointerId) {
          event.preventDefault();
          followDrag(event.clientX, event.clientY);
        }
        return;
      }
      if (!press || event.pointerId !== press.pointerId) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOUSE_DRAG_SLOP) beginDrag(event);
    });
    const release = (drop) => (event) => {
      if (drag && event.pointerId === drag.pointerId) endDrag(drop);
      else if (press && event.pointerId === press.pointerId) press = null;
    };
    window.addEventListener("pointerup", release(true));
    window.addEventListener("pointercancel", release(false));
    // Escape puts the cell back; it reaches no terminal.
    window.addEventListener("keydown", (event) => {
      if (!drag || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      endDrag(false);
    }, true);
  }

  // A pane that cannot attach (a Windows PC's: Herdr there has no terminal
  // attach) is mirrored in its cell, as on its own: the cell's socket streams
  // the pane's screen text, and typing reaches the pane as text and keys
  // (mirror-input.js). Busy is said instead: more terminals would not help.
  function mirrorCell(cell) {
    if (!cell.attached || paused || !cell.connection) return;
    cell.mirroring = true;
    cell.connection.select(cell.paneId, HISTORY_PAGE_LINES);
  }

  function stopMirror(cell) {
    if (!cell.mirroring) return;
    cell.mirroring = false;
    cell.connection?.unwatch();
  }

  function attach(cell) {
    if (cell.attached) return;
    if (!cell.terminal) {
      cell.connection = terminalConnection({
        credentials,
        onOutput(snapshot) {
          if (!cell.mirroring || !cell.attached || snapshot?.paneId !== cell.paneId || typeof snapshot.output !== "string") return;
          if (cell.terminal?.mirror(cell.paneId, snapshot.output)) cell.note.hidden = true;
        },
        onDisconnect() {},
        onAuthenticationRequired,
      });
      cell.terminal = createAttachedTerminal({
        ...terminalOptions,
        host: cell.body,
        connection: cell.connection,
        xterm,
        fontSize,
        // A Herdr grid cell is placed by Herdr's layout. With `fit` it sizes
        // its pane to itself and reads at the usual font, as a tile of this
        // window's view split (which has no layout of Herdr's) does; without,
        // it keeps the pane's size and the font shrinks to fit. None answers
        // herdr's capability queries as typing.
        keepSize: !sizing(),
        quietReplies: true,
        ...(fit && !view ? { minCols: MIN_ATTACH_COLS, minRows: MIN_ATTACH_ROWS, resizeDelay: FIT_RESIZE_DELAY_MS } : {}),
        // A pinch on a cell that keeps its pane's size sizes the grid's text;
        // on one that sizes its pane, the terminal font.
        onFontSizeChange: sizing() ? terminalOptions.onFontSizeChange : (size) => { if (adjustable()) setManualFont(size); },
        onFallback: (paneId, problem) => {
          const busy = problem?.code === "busy" || problem?.code === "too_many_attachments";
          cell.note.textContent = busy ? "Too many terminals are open to show this one." : "Loading output…";
          cell.note.hidden = false;
          if (!busy && cells.get(paneId) === cell) mirrorCell(cell);
        },
        onRetry: (paneId) => {
          if (paused || !cell.attached || cells.get(paneId) !== cell) return;
          if (cell.terminal.show(paneId)) stopMirror(cell);
        },
        onStateChange: ({ ready }) => { if (ready) cell.note.hidden = true; },
        onMirrorInput: (paneId, data) => sendMirrorInput((item) => cell.connection.send(item, { waitForAck: false }), paneId, data),
      });
    }
    cell.attached = true;
    cell.note.hidden = true;
    // A pane that still cannot attach goes on being mirrored.
    if (!paused) {
      if (cell.terminal.show(cell.paneId)) stopMirror(cell);
      else if (cell.mirroring) mirrorCell(cell);
    }
    // A cell joining a fitted board starts at the font the others share.
    if (!sizing() && boardFont !== null && cell.font !== boardFont) {
      cell.font = boardFont;
      cell.terminal.setFontSize(boardFont);
    }
    scheduleBoardFit();
  }

  // A cell that leaves or shrinks lets its pane and socket go.
  function detach(cell) {
    if (!cell.attached) return;
    cell.attached = false;
    cell.terminal.show(null);
    cell.connection.pause();
  }

  // A cell keeps its place but lets its terminal and socket go for good: the
  // next attach makes them anew.
  function release(cell) {
    if (cell.watched) sizeWatch?.unobserve(cell.watched);
    cell.watched = null;
    detach(cell);
    cell.terminal?.dispose();
    cell.terminal = null;
    cell.connection = null;
    cell.mirroring = false;
    cell.font = null;
  }

  function dispose(cell) {
    if (drag?.cell === cell) endDrag(false);
    if (press?.cell === cell) press = null;
    release(cell);
    cell.node.remove();
  }

  // Whether a cell has room for a terminal worth reading: a zoomed pane and a
  // view split's tile always do; a cell that keeps its pane's size has it when
  // Herdr gives the pane room, one that sizes its pane when it holds enough
  // columns and rows at the terminal font.
  function hasRoom(cell) {
    if (view || cell.zoomed) return true;
    if (!fit) return cell.place.cols >= MIN_ATTACH_COLS && cell.place.rows >= MIN_ATTACH_ROWS;
    metrics ??= characterMetrics(getComputedStyle(board).getPropertyValue("--mono").trim() || "monospace");
    const room = cellCapacity({ width: cell.node.clientWidth, height: cell.node.clientHeight, ...metrics(fontSize), dpr: window.devicePixelRatio || 1 });
    return room.cols >= MIN_ATTACH_COLS && room.rows >= MIN_ATTACH_ROWS;
  }

  // Attaches the cell's pane or lets it go, as where it is now allows:
  // lazily, a hidden cell lets its pane go, and a tiny one waits until it is
  // focused or zoomed.
  function settle(cell) {
    const roomy = hasRoom(cell);
    const tiny = !roomy && !cell.focused;
    cell.node.classList.toggle("is-tiny", tiny);
    cell.roomy = roomy;
    // A pane whose machine is away has no terminal to open: the cell says so
    // and the rest of the grid carries on. It attaches again once the machine is back.
    cell.node.classList.toggle("is-offline", cell.offline === true);
    if (cell.offline === true) {
      detach(cell);
      cell.note.textContent = "This machine is offline. The pane returns when it reconnects.";
      cell.note.hidden = false;
      return;
    }
    if (cell.note.textContent.startsWith("This machine is offline")) cell.note.hidden = true;
    if (root.classList.contains("is-waiting") || cell.node.hidden || tiny) detach(cell);
    else attach(cell);
  }

  // Shows the cell's lens as its pane wants and its size allows (cellLens):
  // the chat over the terminal, which stays attached and laid out under it
  // (so it keeps its size, and the pane's), or the terminal. Answers whether
  // the lens changed.
  function showLens(cell) {
    const pane = cell.pane;
    if (!pane) return false;
    // a cell hidden behind another pane's zoom keeps what it last had
    const roomy = cell.node.hidden ? cell.chatRoomy : chatCellRoomy({ width: cell.node.clientWidth, height: cell.node.clientHeight });
    const available = pane.chatAvailable === true && pane.offline !== true;
    const shown = cellLens({ wanted: pane.lens, chatAvailable: available, roomy });
    const lens = cell.node.classList.contains("is-tiny") ? "terminal" : shown.lens;
    const changed = lens !== cell.lens || roomy !== cell.chatRoomy;
    cell.lens = lens;
    cell.chatRoomy = roomy;
    cell.node.dataset.lens = lens;
    cell.chat.hidden = lens !== "chat";
    cell.hint.hidden = !shown.tooSmall;
    cell.lensSwitch.setAttribute("aria-label", `View of ${pane.label}`);
    cell.chatButton.setAttribute("aria-pressed", String(lens === "chat"));
    cell.terminalButton.setAttribute("aria-pressed", String(lens === "terminal"));
    cell.chatButton.setAttribute("aria-disabled", String(!shown.chatEnabled));
    // a pane running wbs shows its plans in this lens (public/wbs/wbs-view.js),
    // and a pane running htop htop's screen read apart (public/htop/htop-view.js)
    const view = Object.hasOwn(LENS_BUTTON_WORDS, pane.lensView ?? "") ? pane.lensView : "chat";
    cell.chatButton.dataset.view = view;
    cell.chatButton.setAttribute("aria-label", `${LENS_BUTTON_WORDS[view]} of ${pane.label}`);
    cell.terminalButton.setAttribute("aria-label", `Show the terminal of ${pane.label}`);
    cell.chatButton.title = !available ? pane.chatTitle ?? "Chat is unavailable for this pane."
      : !roomy ? CHAT_CELL_TOO_SMALL : pane.chatTitle ?? "Show the conversation";
    return changed;
  }

  function createCell(paneId) {
    const node = element("div", "pane-grid-cell");
    node.dataset.paneId = paneId;
    const header = element("div", "pane-grid-cell-header");
    const status = element("span", "pane-grid-status ui-status");
    status.setAttribute("aria-hidden", "true");
    const label = element("span", "pane-grid-label");
    const context = element("small", "pane-grid-context");
    context.hidden = true;
    // Chat or Terminal for this cell alone (the pane header's switch, as icons).
    const lensSwitch = element("span", "pane-grid-lens");
    lensSwitch.setAttribute("role", "group");
    const chatButton = element("button", "pane-grid-lens-chat");
    chatButton.type = "button";
    chatButton.append(icon(CHAT_ICON, { box: "0 0 20 20", className: "lens-icon" }), icon(WBS_ICON, { box: "0 0 20 20", className: "lens-icon lens-icon-wbs" }),
      icon(HTOP_ICON, { box: "0 0 20 20", className: "lens-icon lens-icon-htop" }));
    const terminalButton = element("button", "pane-grid-lens-terminal");
    terminalButton.type = "button";
    terminalButton.title = "Show the terminal";
    terminalButton.append(icon(TERMINAL_ICON, { box: "0 0 20 20", className: "lens-icon" }));
    lensSwitch.append(chatButton, terminalButton);
    const expand = element("button", "pane-grid-expand");
    expand.type = "button";
    expand.append(icon(EXPAND_ICON));
    const menuSlot = element("span", "pane-grid-menu-slot");
    header.append(status, context, label, lensSwitch, expand, menuSlot);
    const body = element("div", "pane-grid-terminal");
    body.hidden = true;
    // The pane's chat, over its terminal (chat-view.js puts it here), and its
    // prompt card under it (prompt-card.js).
    const chat = element("div", "pane-grid-chat");
    chat.hidden = true;
    const dockSlot = element("div", "pane-grid-dock");
    chat.append(dockSlot);
    const hint = element("p", "pane-grid-hint", CHAT_CELL_TOO_SMALL);
    hint.hidden = true;
    // Over its terminal, under the header: the banner of a prompt the pane
    // waits on while the cell shows no chat (prompt-card.js).
    const bannerSlot = element("div", "pane-grid-banner");
    const note = element("p", "pane-grid-note");
    note.hidden = true;
    node.append(header, body, chat, hint, note, bannerSlot);
    // Reachable by Tab; focus arriving in the cell (the cell itself, its
    // terminal's textarea) selects it like a press does.
    node.tabIndex = 0;
    node.setAttribute("role", "group");
    const cell = { paneId, node, header, status, context, label, lensSwitch, chatButton, terminalButton, expand, body, chat, dockSlot, bannerSlot, hint, note,
      menuSlot, menuKey: null, terminal: null, connection: null, attached: false,
      box: null, place: null, zoomed: false, focused: false, roomy: false, font: null, watched: null,
      pane: null, lens: "terminal", chatRoomy: true };
    chatButton.addEventListener("click", () => {
      if (chatButton.getAttribute("aria-disabled") === "true") return;
      onLens(paneId, "chat");
    });
    terminalButton.addEventListener("click", () => onLens(paneId, "terminal"));
    // A mouse held on the header (not on its buttons) may pick the cell up.
    header.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.pointerType === "touch" || event.button !== 0 || drag || press) return;
      if (event.target.closest(HEADER_CONTROLS) || !rearrangeable()) return;
      press = { cell, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    });
    header.addEventListener("lostpointercapture", (event) => {
      if (drag?.cell === cell && event.pointerId === drag.pointerId) endDrag(false);
    });
    // Any press in the cell makes it the selected pane; a press on its
    // terminal also leaves the typing there. Not one on its prompt (the
    // banner, the card under its chat): selecting would put the selected
    // pane's own card there in its place, under the press, and the press
    // would be lost; the prompt's buttons do what they say themselves.
    const onPrompt = (target) => Boolean(target?.closest?.(".pane-grid-banner, .pane-grid-dock"));
    node.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".pane-grid-menu-slot, .pane-grid-expand") || onPrompt(event.target)) return;
      if (selected !== paneId) onSelect(paneId);
    });
    node.addEventListener("focusin", (event) => {
      if (onPrompt(event.target)) return;
      if (selected !== paneId) onSelect(paneId);
    });
    node.addEventListener("keydown", (event) => {
      if (event.target !== node || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      if (selected !== paneId) onSelect(paneId);
      if (cell.attached && cell.lens === "terminal") cell.terminal.focus();
    });
    // A press on a Terminal cell leaves the typing in its terminal; a Chat
    // cell's terminal is hidden, so the typing goes to the composer instead,
    // unless the click was on something of the chat's own (a button, a link,
    // the prompt card's field) or ended a text selection, which stays to copy.
    node.addEventListener("click", (event) => {
      if (event.target.closest(HEADER_CONTROLS)) return;
      if (cell.lens === "chat") {
        if (chatPressTakesComposer(event.target)) onChatPress(paneId);
        return;
      }
      if (cell.attached && cell.lens === "terminal" && !event.target.closest(".pane-grid-terminal")) cell.terminal.focus();
    });
    header.addEventListener("dblclick", (event) => {
      if (event.target.closest(HEADER_CONTROLS)) return;
      onExpand(paneId);
    });
    expand.addEventListener("click", () => onExpand(paneId));
    board.append(node);
    cells.set(paneId, cell);
    return cell;
  }

  return {
    get shown() { return !root.hidden; },
    // Whether `paneId`'s cell is on screen: laid out as Herdr has it and not
    // hidden behind another pane's zoom.
    showsPane(paneId) {
      const cell = cells.get(paneId);
      return !root.hidden && !root.classList.contains("is-waiting") && Boolean(cell) && !cell.node.hidden;
    },
    // Draws the grid of `panes` at `layout`, `selectedPaneId` focused.
    // Cheap to call again: cells are kept, moved and updated in place, and
    // not touched at all when nothing drawn here changed.
    show({ panes, layout, selectedPaneId }) {
      const key = JSON.stringify([panes, layout === undefined ? "waiting" : layout, selectedPaneId]);
      if (key === drawnKey && !root.hidden) return;
      drawnKey = key;
      // Where the cells are now, for the new layout to slide from.
      const before = cellBoxes();
      stopSliding();
      const leaving = [];
      if (!root.isConnected) host.append(root);
      root.hidden = false;
      selected = selectedPaneId;
      const waiting = layout === undefined;
      root.classList.toggle("is-waiting", waiting);
      const info = new Map(panes.map((pane) => [pane.paneId, pane]));
      const placed = gridCells(layout, panes.map((pane) => pane.paneId));
      zoomedPaneId = placed.zoomedPaneId;
      zoomBar.hidden = !zoomedPaneId;
      // The headers show they can be picked up.
      root.classList.toggle("can-rearrange", Boolean(onRearrange) && !zoomedPaneId && !waiting && placed.cells.length >= 2);
      if (zoomedPaneId) zoomText.textContent = `Zoomed: ${info.get(zoomedPaneId)?.label ?? "pane"}`;
      const where = new Map(placed.cells.map((cell) => [cell.paneId, cell]));
      for (const [paneId, cell] of cells) {
        if (where.has(paneId)) continue;
        // A copy of a leaving cell stays where it was while it fades.
        if (before?.has(paneId) && !waiting) {
          const ghost = cell.node.cloneNode(true);
          ghost.classList.add("is-leaving");
          // Not the pane's cell any more: nothing finds it by the pane.
          ghost.dataset.leavingPaneId = paneId;
          delete ghost.dataset.paneId;
          ghost.removeAttribute("tabindex");
          // A Chat cell's copy carries its chat and its card: no id of the page's twice.
          for (const named of ghost.querySelectorAll("[id]")) named.removeAttribute("id");
          ghost.setAttribute("aria-hidden", "true");
          ghost.inert = true;
          leaving.push(ghost);
        }
        dispose(cell);
        cells.delete(paneId);
      }
      // A zoom (made elsewhere) puts a carried cell back.
      if (zoomedPaneId) endDrag(false);
      for (const pane of panes) {
        const place = where.get(pane.paneId);
        if (!place) continue;
        const cell = cells.get(pane.paneId) ?? createCell(pane.paneId);
        const zoomed = pane.paneId === zoomedPaneId;
        const hidden = Boolean(zoomedPaneId) && !zoomed;
        const box = zoomed ? { left: 0, top: 0, width: 1, height: 1 } : place;
        cell.node.hidden = hidden;
        cell.box = box;
        cell.node.style.left = `${box.left * 100}%`;
        cell.node.style.top = `${box.top * 100}%`;
        cell.node.style.width = `${box.width * 100}%`;
        cell.node.style.height = `${box.height * 100}%`;
        const focused = pane.paneId === selectedPaneId;
        cell.node.classList.toggle("is-focused", focused);
        cell.node.dataset.status = pane.status;
        cell.status.className = `pane-grid-status ui-status state-${pane.status}`;
        cell.status.textContent = pane.statusIcon;
        cell.label.textContent = pane.label;
        cell.label.title = pane.label;
        cell.context.hidden = !pane.context;
        cell.context.textContent = pane.context ?? "";
        cell.context.title = pane.context ?? "";
        const named = pane.context ? `${pane.label} (${pane.context})` : pane.label;
        cell.node.setAttribute("aria-label", `${named}, ${pane.statusText}`);
        cell.expand.setAttribute("aria-label", `Open ${pane.label} alone`);
        cell.expand.title = "Open alone";
        const menuKey = String(Boolean(zoomedPaneId));
        if (cell.menuKey !== menuKey) {
          cell.menuKey = menuKey;
          cell.menuSlot.replaceChildren(menuFor(pane, Boolean(zoomedPaneId)));
        }
        // The menu is kept while the pane is renamed; its name follows.
        const more = cell.menuSlot.querySelector("summary");
        if (more) {
          more.setAttribute("aria-label", `More actions for ${pane.label}`);
          more.title = `More actions for ${pane.label}`;
        }
        Object.assign(cell, { place, zoomed, focused, offline: pane.offline === true, pane });
        settle(cell);
      }
      board.append(...leaving);
      // The board takes its new shape before the cells slide into it.
      if (boardFrame !== null) { cancelAnimationFrame(boardFrame); boardFrame = null; }
      fitBoard();
      // Each cell's lens, at the size it has now.
      for (const cell of cells.values()) showLens(cell);
      slide(waiting ? null : before, leaving);
    },
    // Every cell on screen: its pane, its lens, whether it has room for a chat
    // and has one, the host its chat goes in, and the slots for its prompt
    // card (under its chat) and for its banner (over its terminal).
    lensCells() {
      if (root.hidden || root.classList.contains("is-waiting")) return [];
      return visibleCells().map((cell) => ({
        paneId: cell.paneId, lens: cell.lens, roomy: cell.chatRoomy, host: cell.chat, dockSlot: cell.dockSlot,
        bannerSlot: cell.bannerSlot, chatAvailable: cell.pane?.chatAvailable === true && cell.pane?.offline !== true,
        agent: cell.pane?.chatAgent ?? null, status: cell.pane?.status ?? null,
      }));
    },
    // The cell on screen next to `paneId`'s toward `direction` (see
    // cellInDirection), or null.
    neighbor(paneId, direction) {
      if (root.hidden || root.classList.contains("is-waiting")) return null;
      return cellInDirection(visibleCells().map((cell) => ({ paneId: cell.paneId, box: cell.box })), paneId, direction);
    },
    // The lens `paneId`'s cell shows, or null when it has no cell on screen.
    lensOf(paneId) {
      const cell = cells.get(paneId);
      return cell && !root.hidden && !cell.node.hidden ? cell.lens : null;
    },
    // The live terminal of `paneId`'s cell (find in it), or null.
    terminalOf(paneId) {
      const cell = cells.get(paneId);
      return cell?.attached && !root.hidden && !cell.node.hidden ? cell.terminal : null;
    },
    // Moves the focus ring and the typing to `paneId`'s cell.
    focus(paneId, { terminal = true } = {}) {
      selected = paneId;
      drawnKey = null;
      for (const cell of cells.values()) cell.node.classList.toggle("is-focused", cell.paneId === paneId);
      const cell = cells.get(paneId);
      if (terminal && cell?.attached && cell.lens === "terminal") cell.terminal.focus();
    },
    // The terminal font size cells that size their panes read at. Cells that
    // keep their panes' sizes take the font their board fits instead (up to
    // the user's own choice, `manualFont`, or GRID_MAX_FONT).
    setFontSize(size) {
      fontSize = size;
      if (!sizing()) return;
      for (const cell of cells.values()) cell.terminal?.setFontSize(size);
      // A larger font may leave a cell too small to read, a smaller one make room.
      scheduleBoardFit();
    },
    // Whether the cells size their panes to themselves (see createPaneGrid).
    // Changed while shown, every cell attaches its pane again the new way.
    get fit() { return fit; },
    setFit(next) {
      next = Boolean(next);
      if (view || next === fit) return;
      fit = next;
      endDrag(false);
      press = null;
      stopSliding();
      if (boardFrame !== null) { cancelAnimationFrame(boardFrame); boardFrame = null; }
      for (const cell of cells.values()) release(cell);
      boardFont = null;
      unfitBoard();
      if (root.hidden) return;
      for (const cell of cells.values()) settle(cell);
      fitBoard();
    },
    // Whether the user's text size applies here now (see adjustable()), and
    // the font the cells have.
    get adjustable() { return adjustable(); },
    get manualFont() { return manualFont; },
    get font() { return boardFont; },
    // One step smaller or larger from the font the cells have now. A step up
    // that the stage has no room for puts the grid back to fitting itself.
    adjustFont(direction) {
      if (!adjustable()) return false;
      const wanted = adjustedGridFont(boardFont, direction);
      setManualFont(wanted);
      if (direction === "larger" && boardFont < wanted) setManualFont(null);
      return true;
    },
    // Back to the largest font the stage fits.
    resetFont() {
      setManualFont(null);
    },
    // Every cell's socket closes; each keeps its pane, to attach on resume().
    pause() {
      paused = true;
      for (const cell of cells.values()) if (cell.attached) cell.connection.pause();
    },
    // Connects every cell that has a pane again (a socket closed by pause() or
    // by a sign-out), which attaches its pane anew.
    resume() {
      paused = false;
      for (const cell of cells.values()) {
        if (!cell.attached) continue;
        if (cell.terminal.show(cell.paneId)) stopMirror(cell);
        else if (cell.mirroring) mirrorCell(cell);
      }
    },
    // Something of the page's own in a tile's place (the view split's "What
    // goes here?" picker): `node` at `box` (fractions of the board, as a
    // cell's), or null to take it out. It stays until replaced or the grid hides.
    setSlot(node, box = null) {
      if (slot && slot !== node) slot.remove();
      slot = node;
      if (!node || !box) return;
      node.classList.add("pane-grid-slot");
      node.style.left = `${box.left * 100}%`;
      node.style.top = `${box.top * 100}%`;
      node.style.width = `${box.width * 100}%`;
      node.style.height = `${box.height * 100}%`;
      if (node.parentElement !== board) board.append(node);
    },
    // Leaves the grid: every cell lets its pane and its socket go.
    hide() {
      slot?.remove();
      slot = null;
      endDrag(false);
      press = null;
      stopSliding();
      for (const ghost of board.querySelectorAll(".is-leaving")) ghost.remove();
      root.hidden = true;
      zoomBar.hidden = true;
      drawnKey = null;
      for (const cell of cells.values()) dispose(cell);
      cells.clear();
      boardFont = null;
      unfitBoard();
      if (view) root.remove();
    },
  };
}
