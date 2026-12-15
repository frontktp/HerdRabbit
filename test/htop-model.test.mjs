import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { headerColumns, kibOf, parseHtopScreen, percentText, plainText, usageTone } from "../public/htop/htop-model.js";

// Screens of htop 3.3.0 as `herdr pane read --source recent-unwrapped --format ansi`
// returned them (test/fixtures/htop/), in panes of several widths and setups:
// the default (bar meters, 16 cores in four columns) wide and narrow, text
// meters with columns changed, graph and LED meters, the tree view, the I/O
// tab, an open search, and the help and setup screens.
const screen = (name) => readFile(new URL(`./fixtures/htop/${name}.ansi`, import.meta.url), "utf8");

test("the default screen: each core, memory, swap, tasks, load, uptime and the process table", async () => {
  const parsed = parseHtopScreen(await screen("default-wide"));
  assert.equal(parsed.ok, true);
  const { meters } = parsed;
  // the cores in their two-column layout, in order
  assert.deepEqual(meters.cpus.map((core) => core.label), Array.from({ length: 16 }, (_, index) => String(index)));
  assert.deepEqual(meters.cpus.slice(0, 2), [{ label: "0", percent: 70.1 }, { label: "1", percent: 40.9 }]);
  assert.deepEqual(meters.cpus.at(-1), { label: "15", percent: 95.4 });
  assert.equal(meters.cpuIsAverage, true, "no average meter: the cores' average");
  assert.ok(Math.abs(meters.cpu - meters.cpus.reduce((sum, core) => sum + core.percent, 0) / 16) < 1e-9);
  assert.equal(meters.memory.used, "13.1G");
  assert.equal(meters.memory.total, "46.9G");
  assert.ok(Math.abs(meters.memory.fraction - 13.1 / 46.9) < 1e-9);
  assert.deepEqual([meters.swap.used, meters.swap.total], ["13.8G", "32.0G"]);
  assert.deepEqual(meters.tasks, { total: 619, threads: 5097, kernelThreads: 242, running: 10 });
  assert.deepEqual(meters.load, [24.55, 19.61, 23.36]);
  assert.equal(meters.uptime, "3 days, 11:42:47");

  assert.deepEqual(parsed.columns.map((column) => column.title),
    ["PID", "USER", "PRI", "NI", "VIRT", "RES", "SHR", "S", "CPU%", "MEM%", "TIME+", "Command"]);
  assert.deepEqual(parsed.sortedBy, { title: "CPU%", direction: "desc" });
  assert.equal(parsed.processes.length, 7, "the function bar is not a process");
  assert.deepEqual(parsed.processes[0], {
    pid: "3799675", command: "acme-thumbnailer --queue images", cpu: 99.2, memory: 0,
    cells: { PID: "3799675", USER: "deployer", PRI: "20", NI: "0", VIRT: "8300", RES: "2084", SHR: "1964", S: "R",
      "CPU%": "99.2", "MEM%": "0.0", "TIME+": "0:21.94", Command: "acme-thumbnailer --queue images" },
  });
  assert.equal(parsed.processes.at(-1).command, "acme-db-backup --target /mnt/backup/acme 9999");
});

test("a narrow pane: what its edge cut is left out, not read short", async () => {
  const parsed = parseHtopScreen(await screen("default-narrow"));
  assert.equal(parsed.ok, true);
  // "CP" of CPU% at the edge is no column; Command is off the screen
  assert.deepEqual(parsed.columns.map((column) => column.title), ["PID", "USER", "PRI", "NI", "VIRT", "RES", "SHR", "S"]);
  assert.equal(parsed.processes.length, 7);
  assert.equal(parsed.processes[0].command, null);
  assert.equal(parsed.processes[0].cpu, null);
  assert.equal(parsed.processes[0].cells.CP, undefined);
  const { meters } = parsed;
  assert.equal(meters.cpus.length, 16);
  assert.deepEqual(meters.cpus.find((core) => core.label === "12"), { label: "12", percent: 100 });
  // "Tasks: 633, 5285 thr, 2", "Load average: 23.16 19.", "Uptime: 3 days, 11:42:5"
  assert.deepEqual(meters.tasks, { total: 633, threads: 5285, kernelThreads: null, running: null });
  assert.deepEqual(meters.load, [23.16]);
  assert.equal(meters.uptime, null);
});

test("text meters and columns changed in htop's setup", async () => {
  const parsed = parseHtopScreen(await screen("text-columns"));
  const { meters } = parsed;
  // "Avg: 48.2% sys: …": htop's own average, no cores
  assert.equal(meters.cpu, 48.2);
  assert.equal(meters.cpuIsAverage, false);
  assert.deepEqual(meters.cpus, []);
  // "Mem:46.9G used:12.9G …", "Swp:32.0G used:13.8G …"
  assert.deepEqual([meters.memory.used, meters.memory.total], ["12.9G", "46.9G"]);
  assert.deepEqual([meters.swap.used, meters.swap.total], ["13.8G", "32.0G"]);
  assert.deepEqual(meters.load, [22.59, 19.42, 23.24]);
  assert.deepEqual(parsed.columns.map((column) => column.title), ["PID", "USER", "S", "CPU%", "MEM%", "RES", "START", "TIME+", "Command"]);
  assert.deepEqual(parsed.sortedBy, { title: "MEM%", direction: "desc" });
  assert.deepEqual(parsed.processes[0].cells, {
    PID: "3813313", USER: "deployer", S: "R", "CPU%": "20.9", "MEM%": "0.0", RES: "18160", START: "23:02", "TIME+": "0:01.12", Command: "htop -F acme-",
  });
});

test("graph and LED meters are left out; the bar and text ones beside them are read", async () => {
  const parsed = parseHtopScreen(await screen("graph-led"));
  assert.equal(parsed.ok, true);
  const { meters } = parsed;
  assert.equal(meters.cpu, null, "the CPU graph has no number");
  assert.deepEqual(meters.cpus, []);
  assert.equal(meters.memory, null, "the memory LEDs are digits drawn in lines");
  assert.deepEqual([meters.swap.used, meters.swap.total], ["13.7G", "32.0G"]);
  assert.deepEqual(meters.tasks, { total: 670, threads: 5207, kernelThreads: 235, running: 5 });
  assert.equal(parsed.processes.length, 7);
});

test("the tree view: its lines are not part of the command, and its sort is by PID", async () => {
  const parsed = parseHtopScreen(await screen("tree"));
  assert.deepEqual(parsed.sortedBy, { title: "PID", direction: "asc" });
  assert.deepEqual(parsed.processes.map((process) => process.command), [
    "htop -F a", "acme-api --port 8080 --work", "acme-indexer /srv/acme/data", "acme-thumbnailer --queue im",
    "acme-worker queue=default 9", "acme-scheduler --interval 3", "acme-db-backup --target /mn",
  ]);
});

test("the I/O tab: two-word titles and values with spaces stay whole", async () => {
  const parsed = parseHtopScreen(await screen("io-tab"));
  assert.deepEqual(parsed.columns.map((column) => column.title),
    ["PID", "USER", "IO", "DISK R/W", "DISK READ", "DISK WRITE", "SWPD%", "IOD%", "Command"]);
  assert.deepEqual(parsed.sortedBy, { title: "DISK R/W", direction: "desc" });
  assert.deepEqual(parsed.processes[1].cells, {
    PID: "3799558", USER: "deployer", IO: "B4", "DISK R/W": "0.00 B/s", "DISK READ": "0.00 B/s", "DISK WRITE": "0.00 B/s",
    "SWPD%": "N/A", "IOD%": "N/A", Command: "acme-api --port 8080 --workers 4",
  });
  assert.equal(parsed.processes[1].cpu, null);
});

test("an open search bar ends the table like the function bar", async () => {
  const parsed = parseHtopScreen(await screen("search"));
  assert.equal(parsed.processes.length, 7);
  assert.ok(parsed.processes.every((process) => /^\d+$/u.test(process.pid)));
});

test("htop's help and setup screens are not read as a process list", async () => {
  assert.deepEqual(parseHtopScreen(await screen("help")), { ok: false });
  assert.deepEqual(parseHtopScreen(await screen("setup")), { ok: false });
  assert.deepEqual(parseHtopScreen(""), { ok: false });
  assert.deepEqual(parseHtopScreen("$ ls\nREADME.md  src\n"), { ok: false });
});

test("a header is htop's: PID or Command and a title of its own, all in htop's words", () => {
  assert.equal(headerColumns("  PID USER  Command").length, 3);
  assert.equal(headerColumns("PID - Process/thread ID"), null);
  assert.equal(headerColumns("  USER  CPU%  Command").length, 3, "no PID: Command marks the table");
  assert.equal(headerColumns("  USER  CPU%  MEM%"), null, "neither PID nor Command");
  const [cpu, memory] = headerColumns("    PID USER   CPU%▽MEM%   TIME+  Command").slice(2, 4);
  assert.deepEqual([cpu.title, cpu.sort, cpu.start, memory.title, memory.start], ["CPU%", "desc", 15, "MEM%", 20]);
});

test("a long value that runs into Command's title does not cut the command", () => {
  const text = [
    "    PID USER       S  CPU% MEM%   TIME+  Command",
    "      1 root       S   0.0  0.0 120h02:11 /sbin/init splash",
    "     42 root       S   1.5  0.2  0:00.10 -bash",
    "    777 deployer   R  12.0  1.0  0:01.00 node 서버.js --이름 값",
  ].join("\n");
  const parsed = parseHtopScreen(text);
  assert.deepEqual(parsed.processes.map((process) => process.command), ["/sbin/init splash", "-bash", "node 서버.js --이름 값"]);
  assert.equal(parsed.processes[0].cells["TIME+"], "120h02:11");
});

test("escape sequences go, and amounts and tones read as htop means them", () => {
  assert.equal(plainText("\x1b[0m\x1b[38;5;6m  0\x1b[0m\x1b[1m[\x1b]0;title\x07|| 5.0%]\x1b(B"), "  0[|| 5.0%]");
  assert.equal(kibOf("2084"), 2084);
  assert.equal(kibOf("1.5M"), 1.5 * 1024);
  assert.equal(kibOf("46.9G"), 46.9 * 1024 * 1024);
  assert.equal(kibOf("N/A"), null);
  assert.equal(percentText(99.24), "99.2%");
  assert.equal(percentText(null), "–");
  assert.deepEqual([0.2, 0.75, 0.95, Number.NaN].map(usageTone), ["ok", "warning", "danger", "unknown"]);
});
