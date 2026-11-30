// Pi's session files. test/fixtures/pi-session.jsonl was written by Pi's own
// SessionManager (@earendil-works/pi-coding-agent 1.7.0): a prompt whose
// answer reads, edits and runs a failing test, a /tree back to that prompt
// with a summary of the branch left, a second prompt, a command the user ran
// with `!`, a compaction and a last exchange. The rest are written here in
// the same shape.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSessions, resumeCommand } from "../src/agent-sessions.mjs";
import {
  ConversationUnavailable,
  TOOL_OUTPUT_PREVIEW_CHARS,
  forgetConversationState,
  transcriptPage,
  transcriptToolOutput,
} from "../src/conversation/pages.mjs";
import {
  PI_TRANSCRIPT,
  defaultPiAgentDir,
  localPiStore,
  parsePiMetadata,
  parsePiTurns,
  piFolderName,
  piSessionDirOf,
  piSessionIdOf,
} from "../src/conversation/pi.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";

const FIXTURE = new URL("./fixtures/pi-session.jsonl", import.meta.url);
const SESSION_A = "01a22a01-4198-7383-b474-39283ac9e265";
const SESSION_B = "01a22a01-9999-7383-b474-39283ac9e265";
const fileName = (session, time = "2026-11-30T01-10-55-128Z") => `${time}_${session}.jsonl`;
const jsonl = (entries) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
const texts = (turns) => turns.map((turn) => turn.parts.map((part) => part.text ?? `[${part.kind}${part.name ? `:${part.name}` : ""}]`).join(" "));

// A session as Pi writes it: the header, then each entry the child of the one before.
function session(id, messages, cwd = "/work/app") {
  let parent = null;
  const entries = [{ type: "session", version: 3, id, timestamp: "2026-11-30T01:00:00.000Z", cwd }];
  messages.forEach((message, index) => {
    const entryId = `e${String(index).padStart(7, "0")}`;
    entries.push({ type: "message", id: entryId, parentId: parent, timestamp: `2026-11-30T01:00:${String(index).padStart(2, "0")}.000Z`, message });
    parent = entryId;
  });
  return jsonl(entries);
}
const user = (content) => ({ role: "user", content, timestamp: 1 });
const answer = (text) => ({ role: "assistant", content: [{ type: "text", text }], model: "model-a", usage: {}, stopReason: "stop", timestamp: 1 });

async function piHome(context) {
  const agentDir = await mkdtemp(join(tmpdir(), "herdrabbit-pi-"));
  context.after(() => rm(agentDir, { recursive: true, force: true }));
  const write = async (cwd, session, text, mtimeSeconds = null) => {
    const folder = join(agentDir, "sessions", piFolderName(cwd));
    await mkdir(folder, { recursive: true });
    const path = join(folder, fileName(session));
    await writeFile(path, text);
    if (mtimeSeconds !== null) await utimes(path, mtimeSeconds, mtimeSeconds);
    return path;
  };
  return { agentDir, write };
}

test("Pi's folders: the agent dir from PI_CODING_AGENT_DIR (~ included), a working folder's name, a file's session id", () => {
  assert.equal(defaultPiAgentDir({}, "/home/u"), "/home/u/.pi/agent");
  assert.equal(defaultPiAgentDir({ PI_CODING_AGENT_DIR: "/data/pi" }, "/home/u"), "/data/pi");
  assert.equal(defaultPiAgentDir({ PI_CODING_AGENT_DIR: "~/pi" }, "/home/u"), "/home/u/pi");
  assert.equal(defaultPiAgentDir({ PI_CODING_AGENT_DIR: "relative" }, "/home/u"), "/home/u/.pi/agent");
  assert.equal(piFolderName("/home/me/my:app"), "--home-me-my-app--");
  assert.equal(piFolderName("relative"), null);
  assert.equal(piSessionIdOf(`/x/${fileName(SESSION_A)}`), SESSION_A);
  assert.equal(piSessionIdOf("/x/notes.jsonl"), null);
});

test("reads Pi's own file: the branch it shows, folded tool results, edits as diffs, the branch summary, a `!` command and a compaction", async () => {
  const { turns } = parsePiTurns(await readFile(FIXTURE, "utf8"));
  assert.deepEqual(texts(turns), [
    "fix the parser",
    "Tried editing the parser; the tests failed.",
    "try another way",
    "Done another way. [tool:bash]",
    "Summary of everything so far.",
    "and now?",
    "All good.",
  ]);
  // the branch left by /tree (its read, edit, failing test and answer) is not shown
  assert.equal(JSON.stringify(turns).includes("Abandoned answer"), false);
  assert.deepEqual(turns[1].parts[0].kind, "compact");
  const bash = turns[3].parts[1];
  assert.deepEqual([bash.summary, bash.output, bash.error], ["git status", "clean", undefined]);
});

test("a branch's tool calls read as Claude's: output folded in, a failed one marked, Pi's edits shown with old and new text", () => {
  const text = session(SESSION_A, [
    user("fix it"),
    { role: "assistant", content: [
      { type: "thinking", thinking: "Looking" },
      { type: "toolCall", id: "call_read", name: "read", arguments: { path: "src/a.js" } },
      { type: "toolCall", id: "call_edit", name: "edit", arguments: { path: "src/a.js", edits: [{ oldText: "a", newText: "b" }] } },
      { type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "npm test" } },
    ], model: "model-a", stopReason: "toolUse", timestamp: 1 },
    { role: "toolResult", toolCallId: "call_read", toolName: "read", content: [{ type: "text", text: "x".repeat(TOOL_OUTPUT_PREVIEW_CHARS + 5) }], isError: false, timestamp: 1 },
    { role: "toolResult", toolCallId: "call_edit", toolName: "edit", content: [{ type: "text", text: "Edited" }], isError: false, timestamp: 1 },
    { role: "toolResult", toolCallId: "call_bash", toolName: "bash", content: [{ type: "text", text: "1 failing" }], isError: true, timestamp: 1 },
    { role: "assistant", content: [], model: "model-a", stopReason: "error", errorMessage: "rate limited", timestamp: 1 },
    // stopped with Esc: Pi says so in its own words, the chat does not call it an error
    { role: "assistant", content: [], model: "model-a", stopReason: "aborted", errorMessage: "Operation aborted", timestamp: 1 },
  ]);
  const [prompt, work] = parsePiTurns(text).turns;
  assert.deepEqual(prompt.parts, [{ kind: "text", text: "fix it" }]);
  assert.equal(work.parts.length, 5);
  const [thinking, read, edit, bash, failed] = work.parts;
  assert.deepEqual(thinking, { kind: "thinking", text: "Looking" });
  assert.deepEqual([read.name, read.summary, read.output.length, read.output_truncated], ["read", "src/a.js", TOOL_OUTPUT_PREVIEW_CHARS, true]);
  assert.deepEqual(JSON.parse(edit.input), { file_path: "src/a.js", edits: [{ old_string: "a", new_string: "b" }] });
  assert.deepEqual([bash.summary, bash.output, bash.error], ["npm test", "1 failing", true]);
  assert.deepEqual(failed, { kind: "text", text: "Error: rate limited" });
});

test("a torn last line, while Pi is still writing it, is left out until it is whole", () => {
  const whole = session(SESSION_A, [user("hello"), answer("hi there")]);
  const torn = `${whole}{"type":"message","id":"zz","parentId":"e0000001","message":{"role":"assistant","content":[{"type":"te`;
  assert.deepEqual(texts(parsePiTurns(torn).turns), ["hello", "hi there"]);
});

test("a user's image and words both show; the system prompt, a context edit and usage records are not the conversation", () => {
  const text = jsonl([
    { type: "session", version: 3, id: SESSION_A, cwd: "/w" },
    { type: "message", id: "s", parentId: null, message: { role: "system", content: "", sections: { preamble: "You are" } } },
    { type: "message", id: "u", parentId: "s", message: { role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "what is this?" }] } },
    { type: "usage", id: "g", parentId: "u", kind: "cache_warm", usage: {} },
    { type: "context_edit", id: "c", parentId: "g", targetId: "u", replacement: null },
    { type: "custom_message", id: "m", parentId: "c", customType: "ext", content: "shown by an extension", display: true },
    { type: "custom_message", id: "h", parentId: "m", customType: "ext", content: "hidden", display: false },
  ]);
  assert.deepEqual(parsePiTurns(text).turns, [
    { role: "user", ts: null, parts: [{ kind: "image", media_type: "image/png" }, { kind: "text", text: "what is this?" }] },
    { role: "assistant", ts: null, parts: [{ kind: "text", text: "shown by an extension" }] },
  ]);
});

test("metadata: the model and thinking level of the newest answer, and the context it filled", async () => {
  assert.deepEqual(parsePiMetadata(await readFile(FIXTURE, "utf8")), { model: "model-a", reasoning_effort: "high", context: { used: 1500, window: null } });
  const later = jsonl([
    { type: "thinking_level_change", id: "t", parentId: null, thinkingLevel: "low" },
    { type: "message", id: "a", parentId: "t", message: { role: "assistant", content: [], model: "model-b", thinkingLevel: "medium", usage: { input: 10, cacheRead: 5, cacheWrite: 1 } } },
  ]);
  assert.deepEqual(parsePiMetadata(later), { model: "model-b", reasoning_effort: "medium", context: { used: 16, window: null } });
});

test("pages a session through a store, each prompt opening a turn, and fetches a tool's whole output by its id", async (context) => {
  forgetConversationState();
  const { agentDir, write } = await piHome(context);
  const messages = [];
  for (let n = 0; n < 60; n++) messages.push(user(`prompt ${n}`), answer(`answer ${n}`));
  messages.push({ role: "assistant", content: [{ type: "toolCall", id: "call_big", name: "bash", arguments: { command: "cat log" } }], timestamp: 1 });
  messages.push({ role: "toolResult", toolCallId: "call_big", toolName: "bash", content: [{ type: "text", text: "y".repeat(5000) }], isError: false, timestamp: 1 });
  const path = await write("/work/app", SESSION_A, session(SESSION_A, messages));
  const store = localTranscriptStore({ configDir: "/nonexistent", piAgentDir: agentDir });
  const newest = await transcriptPage(PI_TRANSCRIPT, store, path);
  assert.equal(newest.source, "pi-session");
  assert.equal(newest.turns[0].parts[0].text, "prompt 10");
  assert.ok(newest.cursor);
  const older = await transcriptPage(PI_TRANSCRIPT, store, path, { before: newest.cursor });
  assert.deepEqual([older.turns[0].parts[0].text, older.turns.at(-1).parts[0].text, older.cursor], ["prompt 0", "answer 9", null]);
  assert.deepEqual(await transcriptToolOutput(PI_TRANSCRIPT, store, path, "call_big"), { output: "y".repeat(5000), size: 5000 });
});

test("the store finds the file herdr reports only inside Pi's sessions folder, else the folder's newest", async (context) => {
  const { agentDir, write } = await piHome(context);
  const older = await write("/work/app", SESSION_A, session(SESSION_A, [user("older")]), 1_000);
  const newer = await write("/work/app", SESSION_B, session(SESSION_B, [user("newer")]), 2_000);
  const store = localPiStore(agentDir);
  assert.deepEqual(await store.locate({ path: older }), { session: SESSION_A, path: older, mtimeMs: 1_000_000 });
  assert.equal((await store.locate({ cwd: "/work/app" })).path, newer);
  assert.equal(await store.locate({ cwd: "/work/empty" }), null);
  // a file outside the sessions folder, even one named like a session, is never read
  const outside = await mkdtemp(join(tmpdir(), "herdrabbit-pi-outside-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  const stray = join(outside, fileName(SESSION_A));
  await writeFile(stray, session(SESSION_A, [user("secret")]));
  assert.equal(await store.locate({ path: stray }), null);
  // nor a link inside it that leads out
  const link = join(agentDir, "sessions", piFolderName("/work/app"), fileName(SESSION_B, "2026-11-30T02-00-00-000Z"));
  await symlink(stray, link);
  assert.equal(await store.locate({ path: link }), null);
  // ... and the folder's newest, with nothing reported, is never such a link either
  const linkedOnly = join(agentDir, "sessions", piFolderName("/work/linked"));
  await mkdir(linkedOnly, { recursive: true });
  await symlink(stray, join(linkedOnly, fileName(SESSION_A)));
  assert.equal(await store.locate({ cwd: "/work/linked" }), null);
  assert.deepEqual(await store.recent("/work/linked", 5), []);
  // a session folder that is itself a link out of the sessions folder
  await symlink(outside, join(agentDir, "sessions", piFolderName("/work/away")));
  assert.equal(await store.locate({ cwd: "/work/away" }), null);
  // nor a file whose name is not a session file's
  assert.equal(await store.locate({ path: join(agentDir, "sessions", piFolderName("/work/app"), "notes.jsonl") }), null);
  // the file herdr reports as Pi starts, before Pi writes it: that session, nothing to read yet
  const coming = join(agentDir, "sessions", piFolderName("/work/app"), fileName(SESSION_B, "2026-11-30T03-00-00-000Z"));
  assert.deepEqual(await store.locate({ path: coming }), { session: SESSION_B, path: null, mtimeMs: null });
  // ... but only in a folder of Pi's sessions folder
  assert.equal(await store.locate({ path: join(outside, fileName(SESSION_B)) }), null);
});

test("a pane's conversation is the file herdr reports; before Pi writes it the chat is that session's, empty", async (context) => {
  forgetConversationState();
  const { agentDir, write } = await piHome(context);
  const cwd = "/work/app";
  const path = await write(cwd, SESSION_A, session(SESSION_A, [user("hello"), answer("hi there")]));
  const reported = (value) => ({ agent: "pi", kind: "path", source: "herdr:pi", value });
  const coming = join(agentDir, "sessions", piFolderName(cwd), fileName(SESSION_B, "2026-11-30T03-00-00-000Z"));
  const panes = [
    { pane_id: "w1:p1", agent: "pi", cwd, agent_session: reported(path) },
    { pane_id: "w1:p2", agent: "pi", cwd: "/elsewhere", agent_session: reported(coming) },
    { pane_id: "w1:p3", agent: "pi", cwd, agent_session: reported("/etc/passwd") },
    { pane_id: "w1:p4", agent: "pi", cwd, agent_session: { agent: "pi", kind: "id", value: SESSION_A } },
  ];
  const service = new ConversationService({ herdr: { async snapshot() { return { panes }; } }, localStore: localTranscriptStore({ configDir: "/nonexistent", piAgentDir: agentDir }) });
  const page = await service.page("w1:p1");
  assert.equal(page.source, "pi-session");
  assert.deepEqual(texts(page.turns), ["hello", "hi there"]);
  const waiting = await service.page("w1:p2");
  assert.deepEqual([waiting.turns, waiting.history_id], [[], `unwritten-${SESSION_B}`]);
  await assert.rejects(service.page("w1:p3"), (error) => error instanceof ConversationUnavailable && error.reason === "transcript_missing");
  await assert.rejects(service.page("w1:p4"), (error) => error instanceof ConversationUnavailable && error.reason === "no_session_id");
});

test("with nothing reported, the folder's newest is the pane's only when it is the folder's one Pi pane and written since its Pi started", async (context) => {
  forgetConversationState();
  const { agentDir, write } = await piHome(context);
  const cwd = "/work/app";
  await write(cwd, SESSION_A, session(SESSION_A, [user("last time")]), 2_000);
  const service = (panes, startedAt = null) => new ConversationService({
    herdr: {
      async snapshot() { return { panes }; },
      async paneProcessInfo() { return { process_info: { foreground_processes: [{ pid: 4242, name: "pi" }] } }; },
    },
    localStore: localTranscriptStore({ configDir: "/nonexistent", piAgentDir: agentDir }),
    processStartedAt: async () => startedAt,
  });
  const alone = [{ pane_id: "w1:p1", agent: "pi", cwd }];
  assert.equal((await service(alone, 1_000_000).resolve("w1:p1")).session, SESSION_A);
  const pending = await service(alone, 3_000_000).page("w1:p1");
  assert.deepEqual([pending.turns, pending.history_id], [[], "pending"]);
  const two = [...alone, { pane_id: "w1:p2", agent: "pi", cwd }];
  await assert.rejects(service(two).resolve("w1:p1"), (error) => error instanceof ConversationUnavailable && error.reason === "no_session_id");
});

test("a folder's Pi sessions are listed newest first by their name or first prompt, and resumed with --session", async (context) => {
  const { agentDir, write } = await piHome(context);
  const cwd = (await mkdtemp(join(tmpdir(), "herdrabbit-pi-cwd-")));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await write(cwd, SESSION_A, `${session(SESSION_A, [user("first prompt")])}${JSON.stringify({ type: "session_info", id: "n", parentId: "e0000000", name: "Named work" })}\n`, 2_000);
  await write(cwd, SESSION_B, session(SESSION_B, [user("  just\nasked  ")]), 3_000);
  // Pi 1.x writes its whole system prompt first: a line larger than a read's chunk
  const SESSION_C = "01a22a01-cccc-7383-b474-39283ac9e265";
  const system = { role: "system", content: "", sections: { preamble: "p".repeat(300 * 1024) }, timestamp: 1 };
  const named = `${session(SESSION_C, [system, user("after a large system prompt"), ...Array.from({ length: 400 }, (_, n) => answer(`${n} ${"w".repeat(400)}`))])}${JSON.stringify({ type: "session_info", id: "late", parentId: "x", name: "Named late" })}\n`;
  await write(cwd, SESSION_C, named, 1_000);
  const unnamed = session(SESSION_C, [system, user("after a large system prompt")]);
  const SESSION_D = "01a22a01-dddd-7383-b474-39283ac9e265";
  await write(cwd, SESSION_D, unnamed, 500);
  const sessions = new AgentSessions({ store: localTranscriptStore({ configDir: "/nonexistent", piAgentDir: agentDir }) });
  assert.deepEqual(await sessions.list("pi", cwd), [
    { id: SESSION_B, title: "just asked", updatedAt: 3_000_000 },
    { id: SESSION_A, title: "Named work", updatedAt: 2_000_000 },
    { id: SESSION_C, title: "Named late", updatedAt: 1_000_000 },
    { id: SESSION_D, title: "after a large system prompt", updatedAt: 500_000 },
  ]);
  assert.equal(resumeCommand("pi", SESSION_A), `pi --session ${SESSION_A}`);
  assert.equal(resumeCommand("pi", "; rm -rf /"), null);
});

test("the session folder Pi is told to use: the server's PI_CODING_AGENT_SESSION_DIR, else sessionDir of Pi's global settings", () => {
  assert.equal(piSessionDirOf({ PI_CODING_AGENT_SESSION_DIR: "/data/pi-sessions" }, "/home/u", JSON.stringify({ sessionDir: "/elsewhere" })), "/data/pi-sessions");
  assert.equal(piSessionDirOf({ PI_CODING_AGENT_SESSION_DIR: "~/s" }, "/home/u", null), "/home/u/s");
  assert.equal(piSessionDirOf({}, "/home/u", JSON.stringify({ sessionDir: "~/pi-sessions/" })), "/home/u/pi-sessions");
  assert.equal(piSessionDirOf({}, "/home/u", JSON.stringify({ sessionDir: "relative" })), null);
  assert.equal(piSessionDirOf({ PI_CODING_AGENT_SESSION_DIR: "relative" }, "/home/u", JSON.stringify({ sessionDir: "/elsewhere" })), null);
  assert.equal(piSessionDirOf({}, "/home/u", "{ torn"), null);
  assert.equal(piSessionDirOf({}, "/home/u", null), null);
});

test("a session folder Pi is told to use holds every folder's sessions: a pane's are those whose header names its folder", async (context) => {
  forgetConversationState();
  const { agentDir, write } = await piHome(context);
  const custom = await mkdtemp(join(tmpdir(), "herdrabbit-pi-sessions-"));
  context.after(() => rm(custom, { recursive: true, force: true }));
  const inCustom = async (session, cwd, text, mtimeSeconds) => {
    const path = join(custom, fileName(session));
    await writeFile(path, text);
    await utimes(path, mtimeSeconds, mtimeSeconds);
    return path;
  };
  const SESSION_C = "01a22a01-cccc-7383-b474-39283ac9e265";
  const mine = await inCustom(SESSION_A, "/work/app", session(SESSION_A, [user("in the custom folder")], "/work/app"), 3_000);
  await inCustom(SESSION_B, "/work/other", session(SESSION_B, [user("another folder's")], "/work/other"), 4_000);
  // the sessions folder's own still count
  await write("/work/app", SESSION_C, session(SESSION_C, [user("in the sessions folder")]), 2_000);
  const store = localPiStore(agentDir, { sessionDir: custom });
  assert.equal((await store.locate({ cwd: "/work/app" })).path, mine);
  assert.deepEqual((await store.recent("/work/app", 5)).map((item) => item.title), ["in the custom folder", "in the sessions folder"]);
  assert.deepEqual((await store.recent("/work/other", 5)).map((item) => item.title), ["another folder's"]);
  // a reported file there is read, and one Pi has not written yet waits, empty
  assert.equal((await store.locate({ path: mine })).session, SESSION_A);
  assert.deepEqual(await store.locate({ path: join(custom, fileName(SESSION_C, "2026-11-30T09-00-00-000Z")) }), { session: SESSION_C, path: null, mtimeMs: null });
  // only directly in it: not in a folder below it, nor through a link out of it
  await mkdir(join(custom, "below"));
  const below = join(custom, "below", fileName(SESSION_C));
  await writeFile(below, session(SESSION_C, [user("below")], "/work/app"));
  assert.equal(await store.locate({ path: below }), null);
  const outside = await mkdtemp(join(tmpdir(), "herdrabbit-pi-outside-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  const stray = join(outside, fileName(SESSION_C, "2026-11-30T08-00-00-000Z"));
  await writeFile(stray, session(SESSION_C, [user("secret")], "/work/app"));
  const link = join(custom, fileName(SESSION_C, "2026-11-30T08-00-00-000Z"));
  await symlink(stray, link);
  assert.equal(await store.locate({ path: link }), null);
  assert.ok(!(await store.recent("/work/app", 5)).some((item) => item.title === "secret"));
  // without the setting, the custom folder is nothing to read
  assert.equal(await localPiStore(agentDir, { sessionDir: null }).locate({ path: mine }), null);
  // read again on each call: Pi's settings may name it later
  let named = null;
  const later = localPiStore(agentDir, { sessionDir: async () => named });
  assert.equal(await later.locate({ path: mine }), null);
  named = custom;
  assert.equal((await later.locate({ path: mine })).session, SESSION_A);
});
