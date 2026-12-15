// The WBS lens's server side. A pane whose foreground program is `wbs`
// (plan-status's TUI from claude-code-setup: `node <root>/scripts/plan-status.mjs`,
// with no command or `tui`) is a WBS pane, and its plans are read from that
// same script's `list --json`. The JSON is handed on as it is: what counts as
// stalled, long or blocked is plan-status's own judgement (its `flags` and
// `attention`), never worked out again here.
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { paneForegroundProcesses } from "./pane-agent.mjs";

export const WBS_SCRIPT = "plan-status.mjs";
// `node`, `nodejs`, `node22`, `node-22.1`: what the script can run under.
const NODE_PROGRAM = /^node(?:js)?(?:[-.]?\d+(?:\.\d+)*)?$/u;
// plan-status options that take a value, so the value is not read as a command.
const VALUE_OPTIONS = new Set(["--store", "--dir", "--days", "--file", "--worktree"]);
const LIST_TIMEOUT_MS = 10_000;
const MAX_LIST_BYTES = 8 * 1024 * 1024;

// The script a setup without a path of its own installs (~/.claude/scripts).
export function defaultWbsScript(home = homedir()) {
  return join(home, ".claude", "scripts", WBS_SCRIPT);
}

// What a foreground process ({ argv }) says when it is `wbs` showing its
// TUI: the script it runs (an absolute path; a relative one stands for the
// default install, as the process's own folder is not known) and the store it
// was pointed at (`--store`, passed on to `list`), else null. Any other
// command of the script (list, step, touch, …) is not a WBS pane.
export function wbsTargetOf(processInfo, { home = homedir() } = {}) {
  const argv = Array.isArray(processInfo?.argv) ? processInfo.argv : [];
  const [program, script, ...rest] = argv;
  if (typeof program !== "string" || typeof script !== "string") return null;
  if (!NODE_PROGRAM.test(basename(program)) || basename(script) !== WBS_SCRIPT) return null;
  const positional = [];
  let store = null;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (typeof word !== "string") return null;
    if (word.startsWith("--")) {
      const [name, inline] = word.split(/=(.*)/su);
      const value = inline ?? (VALUE_OPTIONS.has(name) ? rest[++index] : undefined);
      if (name === "--store" && typeof value === "string" && value) store = value;
      continue;
    }
    positional.push(word);
  }
  if (positional.length > 0 && positional[0] !== "tui") return null;
  return { script: isAbsolute(script) ? script : defaultWbsScript(home), store };
}

// Why a pane has no WBS to show: `not_wbs` (its program is not wbs, or its
// machine cannot say), `wbs_missing` (the script is not a plan-status.mjs
// file), `wbs_failed` (the script ran but gave no list).
export class WbsUnavailable extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "WbsUnavailable";
    this.reason = reason;
  }
}

const MESSAGES = {
  not_wbs: "This pane is not running wbs.",
  wbs_missing: "The wbs script was not found on this machine.",
  wbs_failed: "wbs could not list its plans.",
};

const unavailable = (reason) => new WbsUnavailable(reason, MESSAGES[reason]);

function runFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

// Reads a pane's plans: { tasks } as `list --json` printed them.
// `run(file, args, options)` resolves the program's stdout (execFile, no shell).
export class WbsService {
  #reading = new Map();

  constructor({ herdr, home = homedir(), nodePath = process.execPath, run = runFile,
    timeoutMs = LIST_TIMEOUT_MS, maxBytes = MAX_LIST_BYTES } = {}) {
    this.herdr = herdr;
    this.home = home;
    this.nodePath = nodePath;
    this.run = run;
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
  }

  // The wbs the pane runs now ({ script, store }), or null.
  async target(paneId) {
    const processes = await paneForegroundProcesses(this.herdr, paneId);
    for (const processInfo of processes) {
      const target = wbsTargetOf(processInfo, { home: this.home });
      if (target) return target;
    }
    return null;
  }

  async list(paneId) {
    const target = await this.target(paneId);
    if (!target) throw unavailable("not_wbs");
    const script = await this.#script(target.script);
    const args = [script, "list", "--json", ...(target.store ? ["--store", target.store] : [])];
    const key = JSON.stringify(args);
    // Several pages polling one pane share one run.
    let reading = this.#reading.get(key);
    if (!reading) {
      reading = this.#read(args).finally(() => this.#reading.delete(key));
      this.#reading.set(key, reading);
    }
    return { tasks: await reading };
  }

  // The script's real path, when it is a file named plan-status.mjs (a link
  // to some other program is not run).
  async #script(path) {
    try {
      const real = await realpath(path);
      if (basename(real) !== WBS_SCRIPT || !(await stat(real)).isFile()) throw new Error("not a plan-status file");
      return real;
    } catch {
      throw unavailable("wbs_missing");
    }
  }

  async #read(args) {
    let stdout;
    try {
      stdout = await this.run(this.nodePath, args, {
        encoding: "utf8",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBytes,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1" },
      });
    } catch {
      throw unavailable("wbs_failed");
    }
    let tasks;
    try {
      tasks = JSON.parse(String(stdout));
    } catch {
      throw unavailable("wbs_failed");
    }
    if (!Array.isArray(tasks)) throw unavailable("wbs_failed");
    return tasks;
  }
}
