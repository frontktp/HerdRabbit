// Browser check of the Chat lens for a Pi pane (desktop and phone): the
// session file herdr's Pi extension reports is read from a temporary Pi
// agent folder, written in Pi's own shape (test/fixtures/pi-session.jsonl
// was written by Pi's SessionManager). Prompts read as bubbles, the answer as
// Markdown, Pi's read, edit and bash calls fold under "Worked for" with their
// verbs (an edit as its diff), a command's whole output loads on request, a
// branch left with /tree is not shown, the working row names Pi (and the
// composer offers Stop), and entries written meanwhile land in the open chat.
// Runs against an in-process fake herdr; nothing reaches a real herdr or Pi.
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { piFolderName } from "../src/conversation/pi.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";
import { PromptService } from "../src/prompt/service.mjs";
import { showLens, waitForLensSwitch } from "./header-controls.mjs";
import { fakePromptHerdr } from "../test/fixtures/claude-prompt.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const SESSION = "01a22a01-4198-7383-b474-39283ac9e265";
const CWD = "/work/pi-chat";
const root = await mkdtemp(join(tmpdir(), "herdrabbit-pi-chat-"));
const agentDir = join(root, "pi-agent");
const sessionPath = join(agentDir, "sessions", piFolderName(CWD), `2026-11-30T01-10-55-128Z_${SESSION}.jsonl`);

// Entries as Pi writes them, each the child of the one before.
let last = null;
let count = 0;
function entry(fields) {
  const id = `e${String(count++).padStart(7, "0")}`;
  const line = { id, parentId: last, timestamp: new Date(Date.UTC(2026, 10, 30, 1, 0, count)).toISOString(), ...fields };
  last = id;
  return `${JSON.stringify(line)}\n`;
}
const message = (fields) => entry({ type: "message", message: { timestamp: 1, ...fields } });
const usage = { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 1020, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const answer = (content, stopReason = "stop") => message({ role: "assistant", content, api: "openai-completions", provider: "test", model: "model-test", usage, stopReason });
const exchange = (n) => message({ role: "user", content: `prompt ${n}` }) + answer([{ type: "text", text: `answer ${n}` }]);

// A conversation as Pi keeps it: 30 prompts, the last answered after reading,
// editing and testing; before it, a branch the user left with /tree.
function conversation() {
  last = null;
  count = 0;
  let text = `${JSON.stringify({ type: "session", version: 3, id: SESSION, timestamp: "2026-11-30T01:00:00.000Z", cwd: CWD })}\n`;
  text += entry({ type: "model_change", provider: "test", modelId: "model-test" });
  text += entry({ type: "thinking_level_change", thinkingLevel: "high" });
  for (let n = 0; n < 29; n++) text += exchange(n);
  const fork = last;
  text += message({ role: "user", content: "the branch left behind" }) + answer([{ type: "text", text: "Abandoned answer" }]);
  last = fork;
  text += entry({ type: "branch_summary", fromId: "e0000000", summary: "Tried another way first." });
  text += message({ role: "user", content: "prompt 29" });
  text += answer([
    { type: "thinking", thinking: "Thinking about the parser" },
    { type: "toolCall", id: "call_read", name: "read", arguments: { path: `${CWD}/src/parse.js` } },
    { type: "toolCall", id: "call_edit", name: "edit", arguments: { path: `${CWD}/src/parse.js`, edits: [{ oldText: "i <= n", newText: "i < n" }] } },
    { type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "npm test -- parse" } },
  ], "toolUse");
  text += message({ role: "toolResult", toolCallId: "call_read", toolName: "read", content: [{ type: "text", text: "for (let i = 0; i <= n; i++) {}" }], isError: false });
  text += message({ role: "toolResult", toolCallId: "call_edit", toolName: "edit", content: [{ type: "text", text: "Edited" }], isError: false });
  text += message({ role: "toolResult", toolCallId: "call_bash", toolName: "bash", content: [{ type: "text", text: `${"ok test\n".repeat(900)}end of output` }], isError: false });
  text += answer([{ type: "text", text: "Answer 29 with **bold** and `code`." }]);
  return text;
}

const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    const pty = { options, exited: new Promise((resolve) => { exit = resolve; }), write() {}, resize() {}, pause() {}, resume() {}, kill() { exit(); } };
    setTimeout(() => options.onData("\x1b[?1049hready terminal\r\n$ "), 10);
    return pty;
  },
});

function world() {
  const template = { workspaces: [{ workspace_id: "w1", label: "Platform" }], tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Release" }] };
  const herdr = fakePromptHerdr({
    panes: [
      { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", label: "Pi", agent: "pi", cwd: CWD,
        agent_session: { agent: "pi", kind: "path", source: "herdr:pi", value: sessionPath }, agent_status: "working" },
    ],
  });
  const snapshot = herdr.snapshot;
  herdr.snapshot = async () => ({ ...(await snapshot()), ...structuredClone(template) });
  return herdr;
}

let herdr = world();
const proxy = new Proxy({}, { get: (_target, name) => (...args) => herdr[name](...args) });
const outer = {
  snapshot: () => proxy.snapshot(),
  readPane: (...args) => proxy.readPane(...args),
  sendKeys: (...args) => proxy.sendKeys(...args),
  sendText: (...args) => proxy.sendText(...args),
};
const prompts = new PromptService({ herdr: outer, pollMs: 300, stepDelayMs: 5, lookMs: 20 });
const { server } = createHerdrHttpServer({
  herdr: outer,
  attachments,
  prompts,
  conversations: new ConversationService({ herdr: outer, localStore: localTranscriptStore({
    configDir: join(root, "claude"), codexHome: join(root, "codex"), opencodeDb: join(root, "opencode.db"), piAgentDir: agentDir,
  }) }),
  logger: { info() {}, error() {} },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const results = [];
try {
  for (const mobile of [false, true]) {
    herdr = world();
    await mkdir(join(agentDir, "sessions", piFolderName(CWD)), { recursive: true });
    await writeFile(sessionPath, conversation());
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const chat = page.locator('.chat-pane[data-pane-id="w1:p1"]');

    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    // A Pi pane has a chat.
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    if (!mobile) await showLens(page, "chat");
    await page.waitForFunction(() => document.querySelector(".terminal-stage")?.dataset.lens === "chat");
    await chat.locator(".chat-turn-agent").first().waitFor({ state: "visible" });

    // The turns: prompts as bubbles, the answer as Markdown; the branch left with /tree is not there.
    const bubbles = await chat.locator(".chat-turn-user .chat-bubble").allTextContents();
    assert.equal(bubbles.filter((bubble) => bubble.trim() === "prompt 29").length, 1);
    assert.equal((await chat.textContent()).includes("Abandoned answer"), false, "the branch left behind is not shown");
    assert.equal((await chat.textContent()).includes("the branch left behind"), false);
    const lastTurn = chat.locator(".chat-turn-agent").last();
    assert.match(await lastTurn.locator(".markdown strong").first().textContent(), /bold/u);
    assert.match(await lastTurn.textContent(), /Answer 29 with/u);
    // The work folds under one header with its verbs; the last turn runs, so it is open.
    const block = lastTurn.locator(".work-block");
    assert.match(await block.locator(".work-block-head").textContent(), /Working….*1 edit.*1 command/u);
    if ((await block.locator(".work-block-head").getAttribute("aria-expanded")) !== "true") await block.locator(".work-block-head").click();
    const rows = await block.locator(".work-row-head").allTextContents();
    assert.ok(rows.some((row) => /Ran\s*npm test -- parse/u.test(row)), `a command row reads "Ran …": ${rows.join(" | ")}`);
    assert.ok(rows.some((row) => /Edited\s*\/work\/pi-chat\/src\/parse\.js/u.test(row)), `an edit row reads "Edited …": ${rows.join(" | ")}`);
    assert.ok(rows.some((row) => /Read\s*\/work\/pi-chat\/src\/parse\.js/u.test(row)), `a read row reads "Read …": ${rows.join(" | ")}`);
    assert.ok(rows.some((row) => /Thinking/u.test(row)), "thinking is a thinking row");
    // The edit's diff and the command's whole output.
    await block.locator(".work-row-head", { hasText: "Edited" }).click();
    assert.match(await block.locator(".chat-diff-del").first().textContent(), /i <= n/u);
    assert.match(await block.locator(".chat-diff-add").first().textContent(), /i < n/u);
    await block.locator(".work-row-head", { hasText: "npm test" }).click();
    await block.locator(".chat-tool-more").click();
    await page.waitForFunction(() => [...document.querySelectorAll(".chat-tool-output pre")].some((pre) => pre.textContent.endsWith("end of output")));

    // Pi works: the row names it, and the composer's button is Stop.
    await page.waitForFunction(() => document.querySelector('.chat-pane[data-pane-id="w1:p1"] .chat-working')?.textContent.startsWith("Pi is working"), null, { timeout: 5_000 });
    await page.waitForFunction(() => document.querySelector("#input-form .send-button")?.dataset.mode === "stop", null, { timeout: 5_000 });

    // Entries written meanwhile land in the open chat.
    await appendFile(sessionPath, exchange(30));
    await page.waitForFunction(() => document.querySelector('.chat-pane[data-pane-id="w1:p1"]')?.textContent.includes("answer 30"), null, { timeout: 5_000 });
    herdr.setStatus("w1:p1", "idle");
    await page.waitForFunction(() => !document.querySelector('.chat-pane[data-pane-id="w1:p1"] .chat-working'), null, { timeout: 5_000 });

    assert.deepEqual(errors, []);
    results.push({ mobile, chatEnabled: true, turns: true, branchHidden: true, toolBlock: true, diff: true, wholeOutput: true, working: "Pi is working", live: true });
    await context.close();
  }
} finally {
  await browser.close();
  attachments.close();
  prompts.stop();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
for (const result of results) console.log(result);
