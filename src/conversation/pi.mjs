// A Pi (pi-coding-agent) pane's conversation, read from the session file Pi
// writes: `<agent dir>/sessions/--<cwd>--/<ISO time>_<uuid>.jsonl`, the agent
// dir `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`, and `<cwd>` the working
// folder with its leading `/` dropped and every `/`, `\` or `:` made `-`.
// Each line is one entry `{ type, id, parentId, timestamp, ... }`; the first
// is the header `{ type: "session", version, id, cwd }`. Paging, cursors and
// tool output lookups are shared with Claude, Codex and Kiro (pages.mjs);
// this file is the Pi format they read with, and the store that finds a
// pane's session.
//
// Pi's entries form a tree: `/tree` and a branch carry the conversation on
// from an earlier entry, in the same file, so a file can hold abandoned
// branches. The branch Pi shows is the chain of parents from the file's last
// entry (Pi takes its last entry as the leaf when it loads a file). A page
// shows the entries of that chain it holds; an entry the chain does not pass
// through is on another branch. An older page has no later entry to start the
// chain from, so it starts it from its own last entry: a branch made across
// a page's edge shows there as the file holds it. Checked against
// @earendil-works/pi-coding-agent 1.7.0 and its predecessor
// @mariozechner/pi-coding-agent 0.73.1 (session version 3 both). The system
// prompt (a `system` message), a context edit and usage records change what
// the model is sent, not the conversation shown: they are not read.
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { TOOL_ID, record, setToolOutput, toolInputFields } from "./pages.mjs";

const string = (value) => (typeof value === "string" ? value : "");

// A session's id: the uuid Pi names its file with (a v7 uuid, lower case).
export const PI_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// A session file's name: Pi's ISO time with `:` and `.` made `-`, then the id.
const SESSION_FILE = new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z_(${PI_SESSION_ID.source.slice(1, -1)})\\.jsonl$`, "u");

// The session id a session file's name carries, or null.
export function piSessionIdOf(path) {
  const match = SESSION_FILE.exec(basename(string(path)));
  return match ? match[1] : null;
}

// Where this server's own Pi keeps its files: `$PI_CODING_AGENT_DIR` (a
// leading `~/` is the home folder, as Pi reads it), else `~/.pi/agent`.
export function defaultPiAgentDir(environment = process.env, home = homedir()) {
  const configured = string(environment.PI_CODING_AGENT_DIR);
  const expanded = configured === "~" ? home : configured.startsWith("~/") ? home + configured.slice(1) : configured;
  return expanded && isAbsolute(expanded) ? expanded : join(home, ".pi", "agent");
}

// The folder Pi keeps a working folder's sessions in, under its sessions folder.
export function piFolderName(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  return `--${cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
}

// ---------------------------------------------------------------------------
// Turns.

// Pi's tools name a file `path` and an edit's words `oldText` / `newText`; the
// chat reads Claude's names, so the common keys are given those.
function shownInput(name, args) {
  const input = { ...args };
  if (typeof input.path === "string" && (name === "read" || name === "edit" || name === "write")) {
    input.file_path = input.path;
    delete input.path;
  }
  if (Array.isArray(input.edits)) {
    input.edits = input.edits.map((edit) => {
      const one = record(edit);
      const shown = { ...one };
      if (typeof one.oldText === "string") { shown.old_string = one.oldText; delete shown.oldText; }
      if (typeof one.newText === "string") { shown.new_string = one.newText; delete shown.newText; }
      return shown;
    });
  }
  return input;
}

// The one-line summary a collapsed tool row shows, from the call's own fields.
function toolSummary(name, input) {
  const first = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url;
  return typeof first === "string" ? first.replace(/\s+/gu, " ").trim().slice(0, 120) : name;
}

// A tool call as the chat shows it, its output still to come.
function toolPart(id, name, input) {
  return { kind: "tool", id, name, summary: toolSummary(name, input), ...toolInputFields(JSON.stringify(input, null, 2)), output: "" };
}

// The words of a message's content: a string, or its text blocks joined.
function words(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => record(block).type === "text").map((block) => string(record(block).text)).join("\n");
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function entriesOf(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // a torn tail line while Pi appends
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) entries.push(entry);
  }
  return entries;
}

// The entries of the branch Pi shows: the chain of parents from the last
// entry, as far as these entries reach. Entries without an id (an older
// session's) are all kept: there is no tree to follow.
export function piBranch(entries) {
  const byId = new Map();
  for (const entry of entries) if (typeof entry.id === "string") byId.set(entry.id, entry);
  const last = [...entries].reverse().find((entry) => typeof entry.id === "string");
  if (!last) return entries;
  const chain = new Set();
  for (let entry = last; entry && !chain.has(entry.id); entry = byId.get(entry.parentId)) chain.add(entry.id);
  return entries.filter((entry) => typeof entry.id !== "string" || chain.has(entry.id));
}

// Splits session text into turns. A user message opens a user turn; the
// assistant's messages (text, thinking, tool calls), over however many steps,
// join one assistant turn; each tool result is folded into the call it
// answers. A compaction, or a branch's summary, marks where the history was
// folded with the summary Pi wrote for it. A command the user ran with `!`
// shows as a bash call of its own.
export function parsePiTurns(text) {
  const turns = [];
  // tool parts still waiting for their result, by call id
  const pending = new Map();
  const assistantTurn = (ts) => {
    const last = turns.at(-1);
    if (last !== undefined && last.role === "assistant") return last;
    const turn = { role: "assistant", ts: ts ?? null, parts: [] };
    turns.push(turn);
    return turn;
  };
  // words an extension shows in Pi's own view, as the agent's
  const shown = (ts, content) => {
    const said = words(content).trim();
    if (said) assistantTurn(ts).parts.push({ kind: "text", text: said });
  };
  for (const entry of piBranch(entriesOf(text))) {
    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      turns.push({ role: "user", ts, parts: [{ kind: "compact", text: string(entry.summary).trim() }] });
      continue;
    }
    if (entry.type === "custom_message") {
      if (entry.display === true) shown(ts, entry.content);
      continue;
    }
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    const role = message.role;
    if (role === "user") {
      const parts = [];
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        const mime = string(record(block).mimeType);
        if (record(block).type === "image" && IMAGE_TYPES.has(mime)) parts.push({ kind: "image", media_type: mime });
      }
      const said = words(message.content);
      if (said.trim()) parts.push({ kind: "text", text: said });
      if (parts.length > 0) turns.push({ role: "user", ts, parts });
      continue;
    }
    if (role === "assistant") {
      const turn = assistantTurn(ts);
      if (ts) turn.end_ts = ts;
      for (const item of Array.isArray(message.content) ? message.content : []) {
        const block = record(item);
        if (block.type === "text" && string(block.text).trim()) {
          turn.parts.push({ kind: "text", text: string(block.text) });
        } else if (block.type === "thinking" && string(block.thinking).trim()) {
          turn.parts.push({ kind: "thinking", text: string(block.thinking) });
        } else if (block.type === "toolCall") {
          const name = string(block.name) || "tool";
          const input = shownInput(name, record(block.arguments));
          const id = typeof block.id === "string" && TOOL_ID.test(block.id) ? block.id : null;
          const part = toolPart(id, name, input);
          turn.parts.push(part);
          if (typeof block.id === "string") pending.set(block.id, part);
        }
      }
      // a reply that failed or was stopped says so where it stopped
      const failed = string(message.errorMessage).trim();
      if (message.stopReason === "error" && failed) turn.parts.push({ kind: "text", text: `Error: ${failed}` });
      continue;
    }
    if (role === "toolResult") {
      const tool = pending.get(message.toolCallId);
      if (tool === undefined) continue;
      pending.delete(message.toolCallId);
      setToolOutput(tool, words(message.content));
      if (message.isError === true) tool.error = true;
      continue;
    }
    if (role === "bashExecution") {
      const part = toolPart(null, "bash", { command: string(message.command) });
      setToolOutput(part, string(message.output));
      if (Number.isInteger(message.exitCode) && message.exitCode !== 0) part.error = true;
      assistantTurn(ts).parts.push(part);
      continue;
    }
    if (role === "custom" && message.display === true) shown(ts, message.content);
    // branchSummary and compactionSummary messages live in the entries above
  }
  return { turns: turns.filter((turn) => turn.parts.length > 0) };
}

// ---------------------------------------------------------------------------
// Metadata: the model the newest answer ran at, its thinking level, and the
// context it filled.

const count = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

export function parsePiMetadata(text) {
  const metadata = { model: null, reasoning_effort: null };
  for (const entry of entriesOf(text)) {
    if (entry.type === "thinking_level_change") {
      const level = string(entry.thinkingLevel).trim();
      metadata.reasoning_effort = level || null;
      continue;
    }
    if (entry.type === "model_change") {
      const model = string(entry.modelId).trim();
      if (model) metadata.model = model;
      continue;
    }
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (message.role !== "assistant") continue;
    const model = string(message.model).trim();
    if (model) metadata.model = model;
    // Pi 1.x records the thinking level each answer asked for
    const level = string(message.thinkingLevel).trim();
    if (level) metadata.reasoning_effort = level;
    const usage = record(message.usage);
    const used = count(usage.input) + count(usage.cacheRead) + count(usage.cacheWrite);
    if (used > 0) metadata.context = { used, window: null };
  }
  return metadata;
}

// ---------------------------------------------------------------------------
// Where pages start, and where a tool's output is.

const USER_MARK = Buffer.from('"role":"user"');

// Offsets (into `bytes`) of the lines that open a turn: each user message.
export function piTurnStarts(bytes) {
  const starts = [];
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(0x0a, offset);
    const end = newline === -1 ? bytes.length : newline;
    const line = bytes.subarray(offset, end);
    if (line.includes(USER_MARK)) {
      let entry = null;
      try { entry = JSON.parse(line.toString("utf8")); } catch { /* a torn line opens nothing */ }
      if (entry?.type === "message" && record(entry.message).role === "user") starts.push(offset);
    }
    offset = end + 1;
  }
  return starts;
}

function piToolOutputIn(entry, toolId) {
  const message = record(entry.message);
  if (entry.type !== "message" || message.role !== "toolResult" || message.toolCallId !== toolId) return null;
  return words(message.content);
}

// How much of a session's start a later page also reads for its settings:
// the model and thinking level Pi writes once, as the session starts.
const HEAD_BYTES = 16 * 1024;

// The Pi session format pages.mjs reads with.
export const PI_TRANSCRIPT = Object.freeze({
  source: "pi-session",
  turnStarts: piTurnStarts,
  parse: parsePiTurns,
  metadata: parsePiMetadata,
  headBytes: HEAD_BYTES,
  toolNeedle: (toolId) => Buffer.from(`"toolCallId":${JSON.stringify(toolId)}`),
  toolOutputIn: piToolOutputIn,
});

// ---------------------------------------------------------------------------
// The store: which file is a pane's session, and a folder's sessions.

// How many files of a folder are looked at, at most.
const MAX_FOLDER_FILES = 2048;
// A session's title is looked for in its first TITLE_SCAN_BYTES, read
// TITLE_CHUNK_BYTES at a time, and a later name in its last TITLE_TAIL_BYTES.
const TITLE_SCAN_BYTES = 2 * 1024 * 1024;
const TITLE_CHUNK_BYTES = 64 * 1024;
const TITLE_TAIL_BYTES = 64 * 1024;
const SESSION_INFO_MARK = Buffer.from('"session_info"');

function absent(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

// This machine's Pi sessions, under `<agent dir>/sessions`.
//   locate({ path, cwd })  -> { session, path, mtimeMs } | null: the file herdr
//                             reports (only one inside the sessions folder),
//                             else the newest of the pane's folder
//   recent(cwd, limit)     -> the folder's sessions, newest first:
//                             { id, title, updatedAt }; one with no
//                             title (nothing said in it) is left out
export function localPiStore(agentDir = defaultPiAgentDir()) {
  const sessions = join(agentDir, "sessions");

  // A path inside the sessions folder that names a session file: its real
  // path with its stats, `{ unwritten: true }` while Pi has not written it
  // (Pi names its file as it starts and writes it with the first answer),
  // null for anything else.
  async function sessionFile(path) {
    if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || piSessionIdOf(path) === null) return null;
    let root;
    try { root = await realpath(sessions); } catch (error) { if (absent(error)) return null; throw error; }
    try {
      const real = await realpath(path);
      if (!real.startsWith(`${root}${sep}`) || piSessionIdOf(real) === null) return null;
      const info = await stat(real);
      return info.isFile() ? { path: real, mtimeMs: info.mtimeMs } : null;
    } catch (error) {
      if (!absent(error)) throw error;
      // not there yet: only a file of a folder inside the sessions folder will be read
      try {
        const folder = await realpath(dirname(path));
        return folder.startsWith(`${root}${sep}`) && dirname(folder) === root ? { unwritten: true } : null;
      } catch (missing) {
        if (absent(missing)) return null;
        throw missing;
      }
    }
  }

  // The session files of a working folder, newest written first: each held
  // to the sessions folder as a reported one is (a link leading out is left out).
  async function filesOf(cwd) {
    const name = piFolderName(cwd);
    if (name === null) return [];
    const folder = join(sessions, name);
    let names;
    try { names = await readdir(folder); } catch (error) { if (absent(error)) return []; throw error; }
    const found = [];
    for (const file of names.slice(0, MAX_FOLDER_FILES)) {
      if (piSessionIdOf(file) === null) continue;
      const inside = await sessionFile(join(folder, file));
      if (inside?.path) found.push(inside);
    }
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? 1 : -1));
  }

  // A session's title: the name `/name` last gave it, else its first prompt.
  // Pi 1.x writes the whole system prompt first, one line that can be large,
  // so the start is read a chunk at a time, up to TITLE_SCAN_BYTES, and only
  // the lines that can be a prompt or a name are parsed. A name given late in
  // a long session is looked for in its last TITLE_TAIL_BYTES too.
  async function titleOf(path) {
    let handle;
    try {
      handle = await open(path, "r");
      const { size } = await handle.stat();
      let name = "";
      let prompt = "";
      // a line that can name the session or hold its first prompt; a torn one holds nothing
      const look = (line) => {
        if (!line.includes(SESSION_INFO_MARK) && (prompt || !line.includes(USER_MARK))) return;
        let entry;
        try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
        if (entry?.type === "session_info" && string(entry.name).trim()) name = string(entry.name);
        if (!prompt && entry?.type === "message" && record(entry.message).role === "user") prompt = words(record(entry.message).content);
      };
      // the start, line by line. `carry` is the line not yet ended; one that
      // grows past a chunk is dropped and `skipping` passes over its rest, up
      // to its newline, so no line larger than a chunk is ever parsed
      let carry = Buffer.alloc(0);
      let skipping = false;
      for (let offset = 0; offset < Math.min(size, TITLE_SCAN_BYTES) && !prompt;) {
        const length = Math.min(TITLE_CHUNK_BYTES, size - offset);
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        let bytes = Buffer.concat([carry, buffer.subarray(0, bytesRead)]);
        for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a)) {
          if (!skipping) look(bytes.subarray(0, newline));
          skipping = false;
          bytes = bytes.subarray(newline + 1);
        }
        carry = bytes.length > TITLE_CHUNK_BYTES ? Buffer.alloc(0) : bytes;
        if (bytes.length > TITLE_CHUNK_BYTES) skipping = true;
      }
      if (!skipping && carry.length > 0 && size <= TITLE_SCAN_BYTES) look(carry);
      // a name given later
      if (size > TITLE_CHUNK_BYTES) {
        const start = Math.max(0, size - TITLE_TAIL_BYTES);
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
        let tail = buffer.subarray(0, bytesRead);
        // the first line read is cut short unless the read starts the file
        if (start > 0) tail = tail.subarray(tail.indexOf(0x0a) + 1);
        for (let newline = tail.indexOf(0x0a); newline !== -1; newline = tail.indexOf(0x0a)) {
          look(tail.subarray(0, newline));
          tail = tail.subarray(newline + 1);
        }
      }
      return name || prompt;
    } catch {
      return "";
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return {
    async locate({ path = null, cwd = null } = {}) {
      const reported = await sessionFile(path);
      if (reported?.unwritten) return { session: piSessionIdOf(path), path: null, mtimeMs: null };
      if (reported) return { session: piSessionIdOf(reported.path), path: reported.path, mtimeMs: reported.mtimeMs };
      if (path !== null) return null;
      const [newest] = await filesOf(cwd);
      return newest ? { session: piSessionIdOf(newest.path), path: newest.path, mtimeMs: newest.mtimeMs } : null;
    },
    async recent(cwd, limit) {
      const listed = [];
      for (const file of await filesOf(cwd)) {
        if (listed.length >= limit) break;
        const title = await titleOf(file.path);
        if (title.trim()) listed.push({ id: piSessionIdOf(file.path), title, updatedAt: Math.round(file.mtimeMs) });
      }
      return listed;
    },
  };
}
