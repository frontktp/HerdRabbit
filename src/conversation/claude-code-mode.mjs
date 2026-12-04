// Claude Code's Code Mode (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`): the model
// writes JavaScript that a `REPL` tool runs, and the calls the script makes
// are recorded after it as entries of their own. What the transcript holds:
//
// - The `REPL` call's input is `{ code, description }`. Its result is the
//   script's output as a `<repl-output eval="N">` element, or `(dispatched #N)`
//   for a script still running when the call returned.
// - A dispatched script's output arrives later as an
//   `<event kind="repl-eval" eval="N">` element: in the result of a `Poll`
//   call the model made for it, or in a `poll_events` attachment when the
//   model made none. Poll's result opens on a `<system>` line naming the
//   delivery's authentic nonces; an event whose opening carries no listed nonce
//   is text inside another event's body, never an event.
// - The text in an element is escaped (`&lt;`, `&amp;`) where it could read as markup.
// - Each call the script made is an assistant entry with `isVirtual: true`,
//   answered by a user entry with `isVirtual: true` whose tool_result is
//   empty; the call's output is in that entry's `toolUseResult`.
//
// These helpers read those shapes for the chat: the REPL row shows the
// script's output, the Poll row is left out, and a call the script made shows
// its own output.
//
// Ported from ovis (MIT, Copyright (c) 2026 devswha),
// https://github.com/devswha/ovis -- server/claude-code-mode.ts.

export const REPL_TOOL = "REPL";
export const POLL_TOOL = "Poll";

// The script's number when a REPL call's result says it went on running.
export function replDispatched(text) {
  const match = /^\(dispatched #(\d{1,9})\)$/u.exec(String(text).trim());
  return match ? Number(match[1]) : null;
}

// An element's text with Claude Code's escapes undone in one pass.
function unescaped(text) {
  return text.replace(/&(lt|gt|amp|quot|#39);/gu, (_whole, name) =>
    name === "lt" ? "<" : name === "gt" ? ">" : name === "amp" ? "&" : name === "quot" ? "\"" : "'");
}

const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag)?.[1] ?? null;
const evalNumber = (value) => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,9}$/u.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
// a value that is not text, as JSON: indented only while it stays short
const asText = (value) => {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    const flat = JSON.stringify(value) ?? "";
    return flat.length <= 2000 ? JSON.stringify(value, null, 2) ?? "" : flat;
  } catch { return ""; }
};
const FAILED = /^(?:threw|error|failed|rejected|refused)$/u;
// A child of an output element, whole or empty (`<result/>`). Its text holds
// no child's tag (Claude Code escapes `<`), so it reads in one pass; an
// opening's attributes stop at the next `<`, so an unclosed one is no scan to the end.
const CHILD = /<(log|result|error|refused)(?:\s[^<>]*)?(?:\/>|>((?:(?!<\/?(?:log|result|error|refused)\b)[\s\S])*)<\/\1>)/gu;

// A script's output from an element's children: `<log>` lines, then
// `<result>`, or `<error>` (`<refused>` when it never ran).
function childrenOutput(body) {
  const parts = [];
  let error = false;
  let found = false;
  for (const match of body.matchAll(CHILD)) {
    found = true;
    if (match[1] === "error" || match[1] === "refused") error = true;
    if (match[2] !== undefined) parts.push(unescaped(match[2]));
    else if (match[1] === "log") parts.push("");
  }
  return found ? { output: parts.join("\n"), error } : null;
}

// The other form of an event's body: one JSON object with `eval`, its
// `status`, its `log` lines and its `result` or `error` (or a `text`).
function jsonOutput(body) {
  const text = body.trim();
  if (!text.startsWith("{")) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  if (!["eval", "log", "result", "error", "text"].some((key) => key in value)) return null;
  const logs = Array.isArray(value.log) ? value.log.map(asText) : typeof value.log === "string" ? [value.log] : [];
  const error = "error" in value || (typeof value.status === "string" && FAILED.test(value.status));
  const end = asText("error" in value ? value.error : "result" in value ? value.result : value.text);
  return { eval: evalNumber(value.eval), output: [...logs, ...(end.length > 0 ? [end] : [])].join("\n"), error };
}

// One event's script output; null for an event of another kind or no number.
function eventOutput(open, body) {
  if (attribute(open, "kind") !== "repl-eval") return null;
  // a JSON body first: its strings are not escaped
  const json = jsonOutput(body);
  const children = json === null ? childrenOutput(body) : null;
  const n = evalNumber(attribute(open, "eval")) ?? json?.eval ?? null;
  if (n === null) return null;
  const read = json ?? children ?? { output: unescaped(body.trim()), error: false };
  const status = attribute(open, "status");
  return { eval: n, output: read.output, error: read.error || (status !== null && FAILED.test(status)), at: attribute(open, "at") };
}

const EVENT_OPEN = /^<event nonce="([A-Za-z0-9_-]+)"[^>]*>/u;
const EVENT_CLOSE = /<\/event(?: nonce="[A-Za-z0-9_-]+")?>/gu;

// The events a text delivers. `nonces` null: the text is one envelope, whose
// first line is its opening. A body ends at its last closing tag.
function events(text, nonces) {
  const lines = text.split("\n");
  const found = [];
  for (const [at, line] of lines.entries()) {
    const open = EVENT_OPEN.exec(line);
    if (open !== null && (nonces === null ? at === 0 : nonces.has(open[1]))) {
      found.push({ open: open[0], body: [line.slice(open[0].length)] });
      continue;
    }
    found.at(-1)?.body.push(line);
  }
  return found.map(({ open, body }) => {
    if (open.endsWith("/>")) return { open, body: "" };
    const joined = body.join("\n");
    const close = [...joined.matchAll(EVENT_CLOSE)].at(-1);
    return { open, body: close === undefined ? joined.trimEnd() : joined.slice(0, close.index) };
  });
}

// The nonces a Poll result's `<system>` line names as this delivery's own.
function deliveryNonces(text) {
  const line = /<system>authentic event nonces for this delivery:([^\n]*)/u.exec(text)?.[1] ?? "";
  const list = line.split(/\s[—–-]\s/u)[0] ?? "";
  return new Set(list.split(/[\s,]+/u).filter((nonce) => /^[A-Za-z0-9_-]+$/u.test(nonce)));
}

// What a Poll result or a `poll_events` envelope delivers: the scripts'
// outputs, and the text of events of other kinds (a `repl-status` line is
// left out: the REPL row already shows the script running).
export function replDeliveries(text, envelope = false) {
  const outputs = [];
  const other = [];
  for (const { open, body } of events(String(text), envelope ? null : deliveryNonces(String(text)))) {
    const output = eventOutput(open, body);
    if (output !== null) outputs.push(output);
    else if (attribute(open, "kind") !== "repl-status" && attribute(open, "kind") !== "repl-eval") other.push(unescaped(body.trim()));
  }
  return { outputs, other };
}

// A REPL call's own result when the script ended in time:
// `<repl-output eval="N">` and its children.
export function replOutput(text) {
  const match = /^\s*(<repl-output(?:\s[^>]*)?>)([\s\S]*)<\/repl-output>\s*$/u.exec(String(text));
  if (match === null) return null;
  const read = childrenOutput(match[2]) ?? { output: unescaped(match[2].trim()), error: false };
  return { eval: evalNumber(attribute(match[1], "eval")), output: read.output, error: read.error, at: null };
}

// What a call a script made printed, from its entry's `toolUseResult` (its
// tool_result is empty): a shell command's stdout and stderr (or, when it
// printed nothing, what its exit code means), a read file's text. Null when
// the entry holds none of them.
// Read only for an empty tool_result: Claude Code versions differ in whether
// they mark the answer `isVirtual` too, and a call with a result of its own
// never comes here.
export function virtualCallOutput(entry) {
  if (entry?.toolUseResult === null || typeof entry?.toolUseResult !== "object" || Array.isArray(entry.toolUseResult)) return null;
  const result = entry.toolUseResult;
  const streams = [result.stdout, result.stderr].filter((stream) => typeof stream === "string" && stream.length > 0);
  if (streams.length > 0) return streams.join("\n");
  if (typeof result.returnCodeInterpretation === "string" && result.returnCodeInterpretation.length > 0) return result.returnCodeInterpretation;
  if (typeof result.file?.content === "string") return result.file.content;
  // a picture read: its bytes went to the model, not here
  if (result.type === "image") return typeof result.file?.type === "string" ? `Image (${result.file.type})` : "Image";
  if (typeof result.filePath === "string" && typeof result.oldString === "string") return `Edited ${result.filePath}`;
  // a file written (its text is the call's input) and an agent started in the background
  if (typeof result.filePath === "string" && (result.type === "create" || result.type === "update")) {
    return `${result.type === "create" ? "Created" : "Updated"} ${result.filePath}`;
  }
  if (result.status === "async_launched") return "Started in the background";
  return null;
}
