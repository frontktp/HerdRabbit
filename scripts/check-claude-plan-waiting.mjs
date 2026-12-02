// Browser check of a Claude plan waiting for an answer, in the Chat lens
// (desktop and phone), its menu under the session-named frame read as a card.
// Claude wrote its plan's file and asked to go ahead in
// the same reply, so the call carries the file as it was before (last week's
// plan): the chat shows the plan as written, and the prompt card under it
// does not show the plan a second time. An earlier plan, approved, folds to
// its first lines and opens whole on request. Runs against an in-process
// fake herdr, a real prompt service reading a plan approval as Claude Code
// 2.1 draws it, and a real conversation service over a transcript in a
// temporary folder; nothing reaches a real herdr.
//
// PLAN_WAITING_SHOTS=<folder> keeps pictures of the chat and its card.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { claudeProjectDir } from "../src/conversation/claude.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";
import { PromptService } from "../src/prompt/service.mjs";
import { fakePromptHerdr } from "../test/fixtures/claude-prompt.mjs";
import { showLens, waitForLensSwitch } from "./header-controls.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const CWD = "/work/island";
const SESSION = "6c3f0d2b-2e4a-4b66-9c7d-8e9f0a1b2c3d";
const root = await mkdtemp(join(tmpdir(), "herdrabbit-plan-waiting-"));
const home = join(root, "home");
const planFile = join(home, ".claude", "plans", "jolly-plan.md");
await mkdir(join(home, ".claude", "plans"), { recursive: true });
const configDir = join(root, "claude");
const project = join(configDir, "projects", claudeProjectDir(CWD));
await mkdir(project, { recursive: true });

const OLD_PLAN = `# 6·7·8번 실험\n\n## 의도\n${Array.from({ length: 30 }, (_, n) => `- 지난 단계 ${n + 1}`).join("\n")}`;
const NEW_PLAN = "# 9~12번 실험\n\n## 의도\n- 장면의 애니메이션을 늘린다.\n\n## 단계\n1. 거품 풍선\n2. 불이 타려면\n\n마지막 줄: 끝.";
await writeFile(planFile, NEW_PLAN);
const at = (seconds) => new Date(Date.UTC(2026, 11, 2, 1, 0, seconds)).toISOString();
const assistant = (seconds, content) => ({ type: "assistant", timestamp: at(seconds), message: { role: "assistant", stop_reason: "tool_use", content } });
await writeFile(join(project, `${SESSION}.jsonl`), `${[
  { type: "user", uuid: "u1", parentUuid: null, timestamp: at(0), message: { role: "user", content: "6·7·8번 계획" } },
  assistant(2, [{ type: "tool_use", id: "p1", name: "ExitPlanMode", input: { plan: OLD_PLAN, planFilePath: planFile } }]),
  { type: "user", timestamp: at(5), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p1",
    content: `User has approved your plan.\n\nYour plan has been saved to: ${planFile}\n\n## Approved Plan:\n${OLD_PLAN}` }] } },
  { type: "assistant", timestamp: at(6), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "다 만들었습니다." }] } },
  { type: "user", uuid: "u2", parentUuid: null, timestamp: at(20), message: { role: "user", content: "9~12번 계획" } },
  // one reply: the plan's file rewritten (by the names Claude Code also takes), then the call
  assistant(30, [{ type: "tool_use", id: "w1", name: "Write", input: { path: planFile, file_text: NEW_PLAN } }]),
  assistant(30, [{ type: "tool_use", id: "p2", name: "ExitPlanMode", input: { plan: OLD_PLAN, planFilePath: planFile } }]),
  { type: "user", timestamp: at(31), toolUseResult: { type: "update", filePath: planFile, content: NEW_PLAN, originalFile: OLD_PLAN },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "w1", content: `The file ${planFile} has been updated successfully.` }] } },
].map((entry) => JSON.stringify(entry)).join("\n")}\n`);

// The approval as Claude Code 2.1.325 draws it in a named session: the plan's
// end, the menu, and the input box's frame named after the session.
const PLAN_SCREEN = `
 ## 단계
 1. 거품 풍선
 2. 불이 타려면

 마지막 줄: 끝.
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
────────────────────────────────────────────────────────────────
 Claude has written up a plan and is ready to execute. Would you like to proceed?
 ❯ 1. Yes, and use auto mode
   2. Yes, manually approve edits
   3. Tell Claude what to change
      shift+tab to approve with this feedback
 ctrl+g to edit in Vim · ~/.claude/plans/jolly-plan.md
${"─".repeat(90)} island-9-12 ─
`;

const herdr = fakePromptHerdr({
  panes: [{ pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", label: "island", agent: "claude", cwd: CWD,
    agent_session: { agent: "claude", kind: "id", value: SESSION }, agent_status: "blocked" }],
  outputs: { "w1:p1": PLAN_SCREEN },
});
const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    setTimeout(() => options.onData(`\x1b[?1049h${PLAN_SCREEN.replaceAll("\n", "\r\n")}`), 10);
    return { options, exited: new Promise((resolve) => { exit = resolve; }), write() {}, resize() {}, pause() {}, resume() {}, kill() { exit(); } };
  },
});
const { server } = createHerdrHttpServer({
  herdr,
  attachments,
  prompts: new PromptService({ herdr, pollMs: 1_000, stepDelayMs: 5, lookMs: 20 }),
  conversations: new ConversationService({ herdr, localStore: localTranscriptStore({ configDir }) }),
  homeDirectory: home,
  logger: { info() {}, error() {} },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const shots = process.env.PLAN_WAITING_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    if (mobile) await page.evaluate(() => document.querySelector("#sidebar-scrim")?.click());
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    if (await page.locator(".terminal-stage").getAttribute("data-lens") !== "chat") await showLens(page, "chat");
    const chat = page.locator('.chat-pane[data-pane-id="w1:p1"]');
    const waiting = chat.locator(".chat-plan.is-waiting");
    await waiting.waitFor({ state: "visible" });

    // The plan as written, not the call's copy of last week's.
    assert.equal(await waiting.locator(".chat-plan-body h4.md-h1").textContent(), "9~12번 실험");
    assert.doesNotMatch(await waiting.textContent(), /지난 단계/u);
    assert.equal(await waiting.locator(".chat-plan-more").count(), 0, "a plan waiting for an answer is shown whole");

    // The card under it asks, and leaves the plan to the chat.
    const card = page.locator("#prompt-dock .prompt-card");
    await card.locator(".prompt-card-note").waitFor();
    assert.equal(await card.locator(".prompt-card-note").textContent(), "The plan is in the chat above.");
    assert.equal(await card.locator(".prompt-card-body").count(), 0, "no second copy of the plan");
    // the two answers; "Tell Claude what to change" is the typed answer below them
    assert.equal(await card.locator(".prompt-card-option").count(), 2);
    if (shots) {
      await waiting.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: join(shots, `waiting-${mobile ? "phone" : "desktop"}.png`) });
    }

    // The approved plan folds to its first lines, and opens whole.
    const approved = chat.locator(".chat-plan.is-approved");
    assert.equal(await approved.evaluate((node) => node.classList.contains("is-capped")), true);
    const more = approved.locator(".chat-plan-more");
    assert.equal(await more.textContent(), "Show the whole plan");
    const folded = await approved.locator(".chat-plan-body").evaluate((node) => node.clientHeight);
    if (shots) {
      await approved.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: join(shots, `approved-folded-${mobile ? "phone" : "desktop"}.png`) });
    }
    await more.click();
    assert.equal(await approved.evaluate((node) => node.classList.contains("is-expanded")), true);
    assert.ok(await approved.locator(".chat-plan-body").evaluate((node) => node.clientHeight) > folded, "opened, it is taller");
    assert.equal(await more.textContent(), "Show less");
    if (shots) await approved.screenshot({ path: join(shots, `approved-open-${mobile ? "phone" : "desktop"}.png`) });

    assert.deepEqual(errors, []);
    console.log({ mobile, asWritten: true, cardLeavesPlan: true, approvedFolds: true });
    await context.close();
  }
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
