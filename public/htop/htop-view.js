// The htop lens: a pane running htop drawn from htop's own screen, read the
// way the terminal's text is read (GET /api/panes/:id/output) every two
// seconds while it is on screen and taken apart by htop-model.js. A wide
// screen shows htop's meters as bars and its process table; a phone shows
// CPU, memory and load as cards and one row per process with its command,
// CPU% and MEM% large. Read only: nothing here sends keys to htop.
//
// It knows only what htop's screen shows: the processes in the pane, as htop
// sorted and filtered them. Every word from the screen is put in as text,
// never as markup.
//
// createHtopView() makes one pane's view with the face the Chat lens gives its
// chats (chat-view.js): root, show, hide, refresh, destroy, visible.
import { parseHtopScreen, percentText, usageTone } from "./htop-model.js?v=1.4.75";

// How often the view on screen reads the pane again.
export const HTOP_REFRESH_MS = 2_000;
// Rows asked of the pane: more than any screen htop is drawn on.
const SCREEN_LINES = 200;
// The columns a phone's row shows large, or leaves out of its small line.
const LARGE = new Set(["Command", "CPU%", "MEM%"]);
const SORT_ARROWS = { desc: "▼", asc: "▲" };

function el(document, tag, { className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null && value !== false) node.setAttribute(name, value === true ? "" : String(value));
  }
  return node;
}

// A bar filled to `fraction` (0..1), coloured by how full it is.
function meterBar(document, fraction, label) {
  const bar = el(document, "span", {
    className: `htop-bar is-${usageTone(fraction)}`,
    attrs: { role: "img", "aria-label": label },
  });
  const fill = el(document, "span", { className: "htop-bar-fill" });
  fill.style.setProperty("--htop-fill", `${(Math.max(0, Math.min(1, fraction)) * 100).toFixed(1)}%`);
  bar.append(fill);
  return bar;
}

const tasksText = (tasks) => [
  `${tasks.total} tasks`,
  tasks.threads === null ? null : `${tasks.threads} threads`,
  tasks.running === null ? null : `${tasks.running} running`,
].filter(Boolean).join(", ");

const loadText = (load) => load.map((value) => value.toFixed(2)).join("  ");

// --- a phone: the cards ---------------------------------------------------------

// `long`: a value of several numbers, drawn smaller so it fits a phone's card.
function card(document, { key, title, value, detail = null, fraction = null, label, long = false }) {
  const box = el(document, "div", { className: "htop-card", attrs: { "data-meter": key } });
  box.append(el(document, "span", { className: "htop-card-title", text: title }));
  box.append(el(document, "span", { className: long ? "htop-card-value is-long" : "htop-card-value", text: value }));
  if (fraction !== null) box.append(meterBar(document, fraction, label ?? `${title} ${value}`));
  if (detail) box.append(el(document, "span", { className: "htop-card-detail", text: detail }));
  return box;
}

// CPU, memory, swap, load, tasks and uptime: each one htop showed in numbers.
export function renderSummary(document, meters) {
  const cards = el(document, "div", { className: "htop-cards" });
  if (meters.cpu !== null) {
    cards.append(card(document, {
      key: "cpu", title: "CPU", value: percentText(meters.cpu), fraction: meters.cpu / 100,
      detail: meters.cpuIsAverage ? `Average of ${meters.cpus.length} cores` : null,
    }));
  }
  if (meters.memory) {
    cards.append(card(document, {
      key: "memory", title: "Memory", value: `${meters.memory.used} / ${meters.memory.total}`, fraction: meters.memory.fraction,
    }));
  }
  if (meters.swap) {
    cards.append(card(document, {
      key: "swap", title: "Swap", value: `${meters.swap.used} / ${meters.swap.total}`, fraction: meters.swap.fraction,
    }));
  }
  if (meters.load) {
    cards.append(card(document, { key: "load", title: "Load average", value: loadText(meters.load), detail: "1, 5, 15 min", long: true }));
  }
  if (meters.tasks) {
    // the count large, threads and running under it
    const detail = tasksText(meters.tasks).split(", ").slice(1).join(", ");
    cards.append(card(document, { key: "tasks", title: "Tasks", value: String(meters.tasks.total), detail: detail || null }));
  }
  if (meters.uptime) cards.append(card(document, { key: "uptime", title: "Uptime", value: meters.uptime, long: true }));
  return cards;
}

// What a phone's row is known by while it is open: its PID, or, on a row
// with no PID on screen, its place and command (so one row opens, not all).
export function rowKey(process, index) {
  return process.pid ? `pid:${process.pid}` : `row:${index}:${process.command ?? ""}`;
}

// A process per row: its command, CPU% and MEM% large, the rest small. A
// row is a button: pressed, it opens to show its whole command, wrapped
// (`open`: the rowKey of each row opened).
export function renderProcessList(document, screen, { open = new Set() } = {}) {
  const list = el(document, "ol", { className: "htop-list", attrs: { "aria-label": "Processes" } });
  const shownTitles = new Set(screen.columns.map((column) => column.title));
  for (const [index, process] of screen.processes.entries()) {
    const key = rowKey(process, index);
    const opened = open.has(key);
    const item = el(document, "li", { className: opened ? "htop-row is-open" : "htop-row", attrs: { "data-pid": process.pid ?? "", "data-key": key } });
    const button = el(document, "button", {
      className: "htop-row-open",
      attrs: { type: "button", "data-action": "expand", "data-key": key, "aria-expanded": String(opened) },
    });
    const top = el(document, "span", { className: "htop-row-top" });
    top.append(el(document, "span", {
      className: "htop-command",
      text: process.command ?? (process.pid ? `PID ${process.pid}` : "–"),
      attrs: { title: process.command ?? undefined },
    }));
    for (const [title, value, key, column] of [["CPU", process.cpu, "cpu", "CPU%"], ["MEM", process.memory, "memory", "MEM%"]]) {
      // a figure only for a column htop shows (its I/O tab has neither)
      if (!shownTitles.has(column)) continue;
      const figure = el(document, "span", { className: `htop-figure is-${key}` });
      figure.append(el(document, "span", { className: "htop-figure-value", text: percentText(value) }),
        el(document, "span", { className: "htop-figure-label", text: title }));
      top.append(figure);
    }
    const rest = screen.columns.filter((column) => !LARGE.has(column.title) && process.cells[column.title] !== undefined);
    const small = el(document, "span", { className: "htop-row-detail" });
    for (const column of rest) {
      const cell = el(document, "span", { className: "htop-detail" });
      cell.append(el(document, "span", { className: "htop-detail-title", text: column.title }),
        el(document, "span", { className: "htop-detail-value", text: process.cells[column.title] }));
      small.append(cell);
    }
    button.append(top, small);
    item.append(button);
    list.append(item);
  }
  return list;
}

// --- a wide screen: the meters and the table ------------------------------------

function meterRow(document, label, value, fraction) {
  const row = el(document, "div", { className: "htop-meter" });
  row.append(el(document, "span", { className: "htop-meter-label", text: label }),
    meterBar(document, fraction, `${label} ${value}`),
    el(document, "span", { className: "htop-meter-value", text: value }));
  return row;
}

// Each core's bar, memory and swap as bars, and the text meters beside them.
export function renderMeters(document, meters) {
  const box = el(document, "div", { className: "htop-meters" });
  if (meters.cpus.length) {
    const cores = el(document, "div", { className: "htop-cores", attrs: { "aria-label": "CPU cores" } });
    for (const core of meters.cpus) cores.append(meterRow(document, core.label, percentText(core.percent), core.percent / 100));
    box.append(cores);
  }
  const side = el(document, "div", { className: "htop-meter-side" });
  if (meters.cpu !== null && (!meters.cpus.length || !meters.cpuIsAverage)) {
    side.append(meterRow(document, "CPU", percentText(meters.cpu), meters.cpu / 100));
  }
  if (meters.memory) side.append(meterRow(document, "Mem", `${meters.memory.used} / ${meters.memory.total}`, meters.memory.fraction));
  if (meters.swap) side.append(meterRow(document, "Swp", `${meters.swap.used} / ${meters.swap.total}`, meters.swap.fraction));
  const facts = el(document, "dl", { className: "htop-facts" });
  const fact = (term, value) => {
    const pair = el(document, "div", { className: "htop-fact" });
    pair.append(el(document, "dt", { text: term }), el(document, "dd", { text: value }));
    facts.append(pair);
  };
  if (meters.cpu !== null && meters.cpuIsAverage) fact("CPU", `${percentText(meters.cpu)} (average of ${meters.cpus.length} cores)`);
  if (meters.tasks) fact("Tasks", tasksText(meters.tasks));
  if (meters.load) fact("Load average", loadText(meters.load));
  if (meters.uptime) fact("Uptime", meters.uptime);
  if (facts.children.length) side.append(facts);
  if (side.children.length) box.append(side);
  return box;
}

// htop's process table as it showed it: its columns, in its order.
export function renderProcessTable(document, screen) {
  const table = el(document, "table", { className: "htop-table" });
  const head = el(document, "thead");
  const headRow = el(document, "tr");
  for (const column of screen.columns) {
    const th = el(document, "th", {
      className: column.numeric ? "is-number" : null,
      text: column.sort ? `${column.title} ${SORT_ARROWS[column.sort]}` : column.title,
      attrs: { scope: "col", "aria-sort": column.sort ? (column.sort === "desc" ? "descending" : "ascending") : null },
    });
    headRow.append(th);
  }
  head.append(headRow);
  const body = el(document, "tbody");
  for (const process of screen.processes) {
    const row = el(document, "tr", { attrs: { "data-pid": process.pid ?? "" } });
    for (const column of screen.columns) {
      const value = process.cells[column.title] ?? "";
      const classes = [column.numeric ? "is-number" : null, column.title === "Command" ? "htop-command" : null].filter(Boolean).join(" ");
      row.append(el(document, "td", { className: classes || null, text: value, attrs: { title: column.title === "Command" && value ? value : null } }));
    }
    body.append(row);
  }
  table.append(head, body);
  return table;
}

// What a screen that is not htop's process list says.
export function renderUnreadable(document) {
  const box = el(document, "div", { className: "htop-empty" });
  box.append(el(document, "p", {
    text: "htop's process list is not on its screen now (its help or setup is open, or its meters fill the pane). " +
      "The Terminal lens shows htop as it is.",
  }));
  box.append(el(document, "button", { className: "secondary-button", text: "Show terminal", attrs: { type: "button", "data-action": "terminal" } }));
  return box;
}

export function createHtopView({ paneId, document = globalThis.document, fetchJson, compact = () => false,
  onAvailability = () => {}, onViewInTerminal = () => {}, refreshMs = HTOP_REFRESH_MS,
  timers = { setInterval: (...args) => globalThis.setInterval(...args), clearInterval: (id) => globalThis.clearInterval(id) } }) {
  const root = el(document, "div", { className: "htop-pane", attrs: { "data-pane-id": paneId } });
  root.hidden = true;
  const toolbar = el(document, "div", { className: "htop-toolbar" });
  const heading = el(document, "h2", { className: "htop-heading", text: "htop" });
  const status = el(document, "p", { className: "htop-status", attrs: { role: "status" } });
  toolbar.append(heading, status);
  const body = el(document, "div", { className: "htop-body", attrs: { tabindex: "-1" } });
  root.append(toolbar, body);

  // The screen last read (parseHtopScreen) and its text, null before the first read.
  let screen = null;
  let loaded = null;
  let error = null;
  let visible = false;
  let timer = null;
  let pending = null;
  let drawnCompact = null;
  // The phone's rows opened to their whole command, by rowKey: kept across
  // reads while the row is still on htop's screen.
  const openRows = new Set();

  function statusText() {
    if (error) return error;
    if (!screen?.ok) return "";
    const count = screen.processes.length;
    const shown = `${count} ${count === 1 ? "process" : "processes"} on htop's screen`;
    return screen.sortedBy ? `${shown}, sorted by ${screen.sortedBy.title}` : shown;
  }

  function draw() {
    const phone = compact();
    drawnCompact = phone;
    root.setAttribute("data-layout", phone ? "phone" : "wide");
    status.textContent = statusText();
    status.setAttribute("data-error", String(error !== null));
    if (screen === null) {
      body.replaceChildren(el(document, "p", { className: "htop-empty", text: "Reading htop…" }));
      return;
    }
    if (!screen.ok) {
      body.replaceChildren(renderUnreadable(document));
      return;
    }
    const parts = phone
      ? [renderSummary(document, screen.meters), renderProcessList(document, screen, { open: openRows })]
      : [renderMeters(document, screen.meters), renderProcessTable(document, screen)];
    if (!screen.processes.length) parts.push(el(document, "p", { className: "htop-empty", text: "No processes on htop's screen." }));
    // the row that had the focus has it again after a redraw
    const focused = document.activeElement?.getAttribute?.("data-action") === "expand"
      ? document.activeElement.getAttribute("data-key") : null;
    // a redraw keeps where the user scrolled to: the focus comes back without scrolling
    const scrolled = body.scrollTop;
    body.replaceChildren(...parts);
    body.scrollTop = scrolled;
    if (focused !== null) {
      [...body.querySelectorAll(".htop-row-open")].find((row) => row.getAttribute("data-key") === focused)?.focus({ preventScroll: true });
    }
  }

  root.addEventListener("click", (event) => {
    const target = event.target?.closest?.("[data-action]");
    if (!target || !root.contains?.(target)) return;
    if (target.dataset.action === "terminal") onViewInTerminal();
    if (target.dataset.action === "expand") {
      const key = target.dataset.key ?? "";
      if (openRows.has(key)) openRows.delete(key);
      else openRows.add(key);
      draw();
    }
  });

  async function load() {
    try {
      const payload = await fetchJson(`/api/panes/${encodeURIComponent(paneId)}/output?lines=${SCREEN_LINES}`);
      const text = typeof payload?.output === "string" ? payload.output : "";
      const changed = text !== loaded || error !== null;
      if (changed) {
        screen = parseHtopScreen(text);
        // a row gone from the screen is closed: a PID used again later is another process
        const shown = new Set(screen.ok ? screen.processes.map(rowKey) : []);
        for (const key of openRows) if (!shown.has(key)) openRows.delete(key);
      }
      loaded = text;
      error = null;
      onAvailability({ available: true });
      if (visible && changed) draw();
    } catch {
      if (screen === null) {
        onAvailability({ available: false, reason: "htop_unreadable" });
        return;
      }
      // what was shown stays, with what went wrong
      error = "Couldn't read htop's screen. Trying again shortly.";
      if (visible) draw();
    }
  }

  function refresh() {
    if (pending) return pending;
    pending = load().finally(() => { pending = null; });
    return pending;
  }

  return {
    kind: "htop",
    paneId,
    root,
    show() {
      visible = true;
      root.hidden = false;
      draw();
      void refresh();
      if (timer === null) {
        timer = timers.setInterval(() => {
          if (document.visibilityState === "hidden") return;
          void refresh();
        }, refreshMs);
      }
    },
    hide() {
      visible = false;
      root.hidden = true;
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
    },
    get visible() { return visible; },
    // the chat lens's `check` asks once to learn whether the pane can be read
    refresh() { return refresh(); },
    // what a chat has that htop's view has not
    setAgent() {},
    setStatus() {},
    sent() { return null; },
    unsent() {},
    pend() { return null; },
    answered() {},
    agentText: "",
    waitingPlan: false,
    // the screen changed between a phone's and a desktop's
    relayout() { if (visible && drawnCompact !== compact()) draw(); },
    destroy() {
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      root.remove();
    },
  };
}
