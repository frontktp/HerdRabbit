// The htop lens's reading of a pane's screen: a pane running htop, read as
// the text herdr reads it (GET /api/panes/:id/output) and taken apart here
// into htop's meters and its process table. Nothing is kept between reads:
// each screen is read on its own, and only what htop's screen shows is known
// (the processes visible in the pane, not every process).
//
// The meters are read in their bar and text modes; a meter htop draws as a
// graph or LEDs has no numbers to read and is left out. The process table is
// cut by its header line: each column is where htop's own header puts it, so
// columns the user added, removed or moved in htop's setup follow.

// Escape sequences herdr's ANSI read carries: CSI (colours), OSC, a
// character set's choice ("ESC ( B"), and the short two-byte ones.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()*+][0-9A-Za-z]|\x1b[@-Z\\-_]/gu;

export function plainText(text) {
  return String(text ?? "").replace(ESCAPES, "");
}

// htop's sort mark sits between two titles in place of their space: "CPU%▽MEM%".
const SORT_MARKS = { "▽": "desc", "▼": "desc", "△": "asc", "▲": "asc" };
const SORT_MARK = /[▽▼△▲]/u;
// A header's titles: upper case words with htop's signs ("CPU%", "TIME+",
// "DISK R/W"), and "Command".
const TITLE = /^(?:Command|[A-Z][A-Z0-9_%+/#:.-]*)$/u;
// Titles of two words ("DISK READ", "DISK R/W"): one column.
const JOINED_TITLES = new Set(["DISK"]);
// Columns whose values are numbers, drawn right aligned.
const TEXT_COLUMNS = new Set(["USER", "Command", "S", "TTY", "START", "CGROUP", "SECATTR", "CONTAINER", "COMM", "EXE", "CWD"]);

// htop's column titles (Linux, 3.x), to tell a title the pane's edge cut
// ("CP" of "CPU%") from a whole one.
const KNOWN_TITLES = new Set([
  "PID", "PPID", "PGRP", "SID", "TTY", "TPGID", "MINFLT", "CMINFLT", "MAJFLT", "CMAJFLT", "UTIME", "STIME", "CUTIME",
  "CSTIME", "PRI", "NI", "START", "CPU", "VIRT", "RES", "SHR", "CODE", "DATA", "LIB", "DIRTY", "TRS", "DRS", "LRS",
  "S", "USER", "UID", "CPU%", "MEM%", "TIME+", "NLWP", "TGID", "CTID", "VPID", "VXID", "IO", "IORR", "IOWR", "IORD",
  "IOWRITE", "IOREAD", "DISK R/W", "DISK READ", "DISK WRITE", "DISK R/Mv", "SWPD%", "IOD%", "CGROUP", "OOM", "CTXT",
  "SECATTR", "PSS", "SWAP", "M_SWAP", "PSSWP", "ELAPSED", "GPU%", "GPU_TIME", "AUTOGROUP", "COMM", "EXE", "CWD",
  "CONTAINER", "NUMA", "SCHED", "CCGROUP", "%CPU", "Command",
]);

const MULTIPLIERS = { K: 1, M: 1024, G: 1024 ** 2, T: 1024 ** 3, P: 1024 ** 4, E: 1024 ** 5 };

// A memory amount as htop prints it ("13.1G", "865M", "2084"), in KiB; null
// when it is not one.
export function kibOf(text) {
  const match = /^(\d+(?:\.\d+)?)([KMGTPE]?)$/u.exec(String(text ?? "").trim());
  if (!match) return null;
  return Number(match[1]) * MULTIPLIERS[match[2] || "K"];
}

function amount(used, total) {
  const usedKib = kibOf(used);
  const totalKib = kibOf(total);
  if (usedKib === null || totalKib === null) return null;
  return { used, total, fraction: totalKib > 0 ? Math.min(1, usedKib / totalKib) : 0 };
}

// The words of a line with where each starts and ends.
function words(line) {
  const found = [];
  for (const match of line.matchAll(/\S+/gu)) found.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  return found;
}

// The columns of a header line ({ title, start, end, numeric, sort }), or null
// when the line is not htop's table header.
export function headerColumns(line, width = Infinity) {
  const columns = [];
  for (const word of words(line)) {
    // "CPU%▽MEM%": two titles and the mark of the one sorted by
    let at = word.start;
    for (const part of word.text.split(/([▽▼△▲])/u)) {
      if (!part) continue;
      if (SORT_MARK.test(part)) {
        if (columns.length) columns.at(-1).sort = SORT_MARKS[part];
      } else {
        columns.push({ title: part, start: at, end: at + part.length, sort: null });
      }
      at += part.length;
    }
  }
  // "DISK" "R/W" -> "DISK R/W"
  for (let index = columns.length - 2; index >= 0; index -= 1) {
    if (JOINED_TITLES.has(columns[index].title) && columns[index + 1].start === columns[index].end + 1) {
      const next = columns.splice(index + 1, 1)[0];
      Object.assign(columns[index], { title: `${columns[index].title} ${next.title}`, end: next.end, sort: next.sort ?? columns[index].sort });
    }
  }
  if (columns.length < 3 || !columns.every((column) => TITLE.test(column.title.replace(" ", "")))) return null;
  const titles = new Set(columns.map((column) => column.title));
  // htop's setup can take PID off the screen: then Command marks the table
  if (!(titles.has("PID") || titles.has("Command")) || !["Command", "CPU%", "MEM%", "USER"].some((title) => titles.has(title))) return null;
  for (const column of columns) column.numeric = !TEXT_COLUMNS.has(column.title);
  // a title the pane's edge cut ("CP"): its column is not shown
  const last = columns.at(-1);
  if (last.end >= width && !KNOWN_TITLES.has(last.title)) last.cut = true;
  return columns;
}

// The lines that end the table: the function bar ("F1Help F2Setup …"), and
// the search and filter bars that take its place.
const FUNCTION_BAR = /^(?:F\d+|S-F\d+|Esc|Enter)[A-Za-z]/u;

// Box drawing that htop's tree view puts before a command.
const TREE_PREFIX = /^(?:[│├└┌┬┼─╰╭]|[|`]-|\s)+/u;

// One process row by the header's columns: { cells: { title: text }, command }.
function readRow(line, columns) {
  const cells = {};
  const commandIndex = columns.findIndex((column) => column.title === "Command");
  let before = line;
  let command = null;
  if (commandIndex !== -1) {
    // the command starts under its title; a value that ran into the title
    // (a long TIME+) pushes it to the next space
    let start = columns[commandIndex].start;
    while (start > 0 && start < line.length && !/\s/u.test(line[start - 1])) start += 1;
    before = line.slice(0, start);
    command = line.slice(start).trim().replace(TREE_PREFIX, "");
  }
  const others = columns.filter((column) => column.title !== "Command");
  for (const word of words(before)) {
    // the column whose title overlaps the word most, else the nearest
    let best = null;
    let bestScore = -Infinity;
    for (const column of others) {
      const overlap = Math.min(word.end, column.end) - Math.max(word.start, column.start);
      const score = overlap > 0 ? overlap : -Math.min(Math.abs(word.start - column.end), Math.abs(column.start - word.end));
      if (score > bestScore) { best = column; bestScore = score; }
    }
    if (!best) continue;
    cells[best.title] = cells[best.title] ? `${cells[best.title]} ${word.text}` : word.text;
  }
  if (command !== null) cells.Command = command;
  for (const column of columns) if (column.cut) delete cells[column.title];
  return cells;
}

const number = (text) => {
  const value = Number.parseFloat(text);
  return Number.isFinite(value) && /^-?\d/u.test(String(text ?? "").trim()) ? value : null;
};

// --- the meters ----------------------------------------------------------------

// A meter in bar mode: "  3[|||||   12.3%]", "Mem[||||  13.1G/46.9G]".
const BAR_METER = /(?:^|[\s\]])([A-Za-z]+|\d+)\[([^[\]]*)\]/gu;
const PERCENT_END = /(\d+(?:\.\d+)?)%\s*$/u;
const AMOUNT_END = /(\d+(?:\.\d+)?[KMGTPE]?)\/(\d+(?:\.\d+)?[KMGTPE]?)\s*$/u;
// A CPU meter in text mode: "Avg: 48.2% sys: 26.6% …", "  3: 12.3% …".
const CPU_TEXT = /(?:^|\s)(Avg|CPU|\d+):\s*(\d+(?:\.\d+)?)%/gu;
// Memory and swap in text mode: "Mem:46.9G used:12.9G …".
const AMOUNT_TEXT = /(?:^|\s)(Mem|Swp):\s*(\d+(?:\.\d+)?[KMGTPE]?)\s+used:\s*(\d+(?:\.\d+)?[KMGTPE]?)/gu;
const TASKS = /Tasks:\s*(\d+)(?:,\s*(\d+)\s+thr)?(?:,\s*(\d+)\s+kthr)?(?:;\s*(\d+)\s+running)?/u;
// Two decimals each, so a value cut by the pane's edge is not read short.
const LOAD = /Load(?: average)?:((?:\s+\d+\.\d\d(?=\s|$))+)/u;
const UPTIME = /Uptime:\s*((?:\d+ days?(?:\(!\))?, )?\d+:\d\d:\d\d)/u;

function readMeters(lines) {
  const cpus = [];
  let average = null;
  let memory = null;
  let swap = null;
  let tasks = null;
  let load = null;
  let uptime = null;
  const seenCpus = new Set();
  const addCpu = (label, percent) => {
    if (seenCpus.has(label)) return;
    seenCpus.add(label);
    cpus.push({ label, percent });
  };
  for (const line of lines) {
    for (const match of line.matchAll(BAR_METER)) {
      const [, label, inside] = match;
      if (/^\d+$/u.test(label) || label === "Avg" || label === "CPU") {
        const percent = PERCENT_END.exec(inside);
        if (!percent) continue;
        if (/^\d+$/u.test(label)) addCpu(label, Number(percent[1]));
        else average ??= Number(percent[1]);
      } else if (label === "Mem" || label === "Swp") {
        const found = AMOUNT_END.exec(inside);
        const value = found && amount(found[1], found[2]);
        if (value && label === "Mem") memory ??= value;
        if (value && label === "Swp") swap ??= value;
      }
    }
    for (const match of line.matchAll(CPU_TEXT)) {
      if (/^\d+$/u.test(match[1])) addCpu(match[1], Number(match[2]));
      else average ??= Number(match[2]);
    }
    for (const match of line.matchAll(AMOUNT_TEXT)) {
      const value = amount(match[3], match[2]);
      if (value && match[1] === "Mem") memory ??= value;
      if (value && match[1] === "Swp") swap ??= value;
    }
    const taskMatch = TASKS.exec(line);
    if (taskMatch && !tasks) {
      tasks = {
        total: Number(taskMatch[1]),
        threads: taskMatch[2] === undefined ? null : Number(taskMatch[2]),
        kernelThreads: taskMatch[3] === undefined ? null : Number(taskMatch[3]),
        running: taskMatch[4] === undefined ? null : Number(taskMatch[4]),
      };
    }
    const loadMatch = LOAD.exec(line);
    if (loadMatch && !load) load = loadMatch[1].trim().split(/\s+/u).map(Number);
    const uptimeMatch = UPTIME.exec(line);
    if (uptimeMatch && !uptime) uptime = uptimeMatch[1];
  }
  cpus.sort((a, b) => Number(a.label) - Number(b.label));
  // the average of the cores when htop shows no average of its own
  const cpu = average ?? (cpus.length ? cpus.reduce((sum, core) => sum + core.percent, 0) / cpus.length : null);
  return { cpus, cpu, cpuIsAverage: average === null && cpus.length > 0, memory, swap, tasks, load, uptime };
}

// --- the screen ------------------------------------------------------------------

// What htop's screen shows: { ok: true, meters, columns, processes, sortedBy }
// or { ok: false } when the screen is not htop's main screen (its help or
// setup, or a header so tall the table is off the pane).
export function parseHtopScreen(text) {
  const raw = plainText(text).split(/\r?\n/u).map((line) => line.replace(/\r/gu, ""));
  // the pane's width: htop fills its lines to the edge
  const width = Math.max(0, ...raw.map((line) => line.length));
  const lines = raw.map((line) => line.replace(/\s+$/u, ""));
  let headerAt = -1;
  let columns = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    columns = headerColumns(lines[index], width);
    if (columns) { headerAt = index; break; }
  }
  if (!columns) return { ok: false };
  const processes = [];
  for (const line of lines.slice(headerAt + 1)) {
    if (!line.trim()) continue;
    if (FUNCTION_BAR.test(line.trimStart())) break;
    const cells = readRow(line, columns);
    if (Object.keys(cells).length === 0) continue;
    processes.push({
      pid: cells.PID ?? null,
      command: cells.Command ?? null,
      cpu: number(cells["CPU%"]),
      memory: number(cells["MEM%"]),
      cells,
    });
  }
  const sorted = columns.find((column) => column.sort);
  return {
    ok: true,
    meters: readMeters(lines.slice(0, headerAt)),
    columns: columns.filter((column) => !column.cut).map(({ title, numeric, sort }) => ({ title, numeric, sort })),
    processes,
    sortedBy: sorted ? { title: sorted.title, direction: sorted.sort } : null,
  };
}

// A percentage as htop shows it ("12.3%"), or "–" when unknown.
export function percentText(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : "–";
}

// The tone of a load: ok, warning past 70%, danger past 90%.
export function usageTone(fraction) {
  if (!Number.isFinite(fraction)) return "unknown";
  if (fraction >= 0.9) return "danger";
  if (fraction >= 0.7) return "warning";
  return "ok";
}
