// Browser check of a Claude plan and question in the Chat lens (desktop and
// phone): an ExitPlanMode plan longer than a page carries of a tool's input
// reads whole, as Markdown, in the open between the work that led to it and
// the work that carried it out, with whether it was approved and its file; a
// plan the user turned down shows what they wrote back; an AskUserQuestion
// row shows the questions, their choices and the answers given. Runs against
// a fake herdr and a transcript in a temporary Claude folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { claudeProjectDir } from "../src/conversation/claude.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";
import { showLens, waitForLensSwitch } from "./header-controls.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const SESSION = "7b2e3d4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const root = await mkdtemp(join(tmpdir(), "herdrabbit-plan-chat-"));
const work = join(root, "omni");
await mkdir(work, { recursive: true });
const planFile = join(root, "plans", "serene-knitting-galaxy.md");
await mkdir(join(root, "plans"), { recursive: true });
const configDir = join(root, "claude");
const project = join(configDir, "projects", claudeProjectDir(work));
await mkdir(project, { recursive: true });

const PLAN = "# 그룹방 답변 공개 판정\n\n## 의도\n- 봐도 되면 **방에 바로** 답한다.\n\n## 단계\n1. 단계 1: `src/step-1.mjs`를 고친다.\n2. 단계 2: `src/step-2.mjs`를 고친다.\n3. 단계 3: `src/step-3.mjs`를 고친다.\n4. 단계 4: `src/step-4.mjs`를 고친다.\n5. 단계 5: `src/step-5.mjs`를 고친다.\n6. 단계 6: `src/step-6.mjs`를 고친다.\n7. 단계 7: `src/step-7.mjs`를 고친다.\n8. 단계 8: `src/step-8.mjs`를 고친다.\n9. 단계 9: `src/step-9.mjs`를 고친다.\n10. 단계 10: `src/step-10.mjs`를 고친다.\n11. 단계 11: `src/step-11.mjs`를 고친다.\n12. 단계 12: `src/step-12.mjs`를 고친다.\n13. 단계 13: `src/step-13.mjs`를 고친다.\n14. 단계 14: `src/step-14.mjs`를 고친다.\n15. 단계 15: `src/step-15.mjs`를 고친다.\n16. 단계 16: `src/step-16.mjs`를 고친다.\n17. 단계 17: `src/step-17.mjs`를 고친다.\n18. 단계 18: `src/step-18.mjs`를 고친다.\n19. 단계 19: `src/step-19.mjs`를 고친다.\n20. 단계 20: `src/step-20.mjs`를 고친다.\n21. 단계 21: `src/step-21.mjs`를 고친다.\n22. 단계 22: `src/step-22.mjs`를 고친다.\n23. 단계 23: `src/step-23.mjs`를 고친다.\n24. 단계 24: `src/step-24.mjs`를 고친다.\n25. 단계 25: `src/step-25.mjs`를 고친다.\n26. 단계 26: `src/step-26.mjs`를 고친다.\n27. 단계 27: `src/step-27.mjs`를 고친다.\n28. 단계 28: `src/step-28.mjs`를 고친다.\n29. 단계 29: `src/step-29.mjs`를 고친다.\n30. 단계 30: `src/step-30.mjs`를 고친다.\n31. 단계 31: `src/step-31.mjs`를 고친다.\n32. 단계 32: `src/step-32.mjs`를 고친다.\n33. 단계 33: `src/step-33.mjs`를 고친다.\n34. 단계 34: `src/step-34.mjs`를 고친다.\n35. 단계 35: `src/step-35.mjs`를 고친다.\n36. 단계 36: `src/step-36.mjs`를 고친다.\n37. 단계 37: `src/step-37.mjs`를 고친다.\n38. 단계 38: `src/step-38.mjs`를 고친다.\n39. 단계 39: `src/step-39.mjs`를 고친다.\n40. 단계 40: `src/step-40.mjs`를 고친다.\n41. 단계 41: `src/step-41.mjs`를 고친다.\n42. 단계 42: `src/step-42.mjs`를 고친다.\n43. 단계 43: `src/step-43.mjs`를 고친다.\n44. 단계 44: `src/step-44.mjs`를 고친다.\n45. 단계 45: `src/step-45.mjs`를 고친다.\n46. 단계 46: `src/step-46.mjs`를 고친다.\n47. 단계 47: `src/step-47.mjs`를 고친다.\n48. 단계 48: `src/step-48.mjs`를 고친다.\n49. 단계 49: `src/step-49.mjs`를 고친다.\n50. 단계 50: `src/step-50.mjs`를 고친다.\n51. 단계 51: `src/step-51.mjs`를 고친다.\n52. 단계 52: `src/step-52.mjs`를 고친다.\n53. 단계 53: `src/step-53.mjs`를 고친다.\n54. 단계 54: `src/step-54.mjs`를 고친다.\n55. 단계 55: `src/step-55.mjs`를 고친다.\n56. 단계 56: `src/step-56.mjs`를 고친다.\n57. 단계 57: `src/step-57.mjs`를 고친다.\n58. 단계 58: `src/step-58.mjs`를 고친다.\n59. 단계 59: `src/step-59.mjs`를 고친다.\n60. 단계 60: `src/step-60.mjs`를 고친다.\n61. 단계 61: `src/step-61.mjs`를 고친다.\n62. 단계 62: `src/step-62.mjs`를 고친다.\n63. 단계 63: `src/step-63.mjs`를 고친다.\n64. 단계 64: `src/step-64.mjs`를 고친다.\n65. 단계 65: `src/step-65.mjs`를 고친다.\n66. 단계 66: `src/step-66.mjs`를 고친다.\n67. 단계 67: `src/step-67.mjs`를 고친다.\n68. 단계 68: `src/step-68.mjs`를 고친다.\n69. 단계 69: `src/step-69.mjs`를 고친다.\n70. 단계 70: `src/step-70.mjs`를 고친다.\n71. 단계 71: `src/step-71.mjs`를 고친다.\n72. 단계 72: `src/step-72.mjs`를 고친다.\n73. 단계 73: `src/step-73.mjs`를 고친다.\n74. 단계 74: `src/step-74.mjs`를 고친다.\n75. 단계 75: `src/step-75.mjs`를 고친다.\n76. 단계 76: `src/step-76.mjs`를 고친다.\n77. 단계 77: `src/step-77.mjs`를 고친다.\n78. 단계 78: `src/step-78.mjs`를 고친다.\n79. 단계 79: `src/step-79.mjs`를 고친다.\n80. 단계 80: `src/step-80.mjs`를 고친다.\n81. 단계 81: `src/step-81.mjs`를 고친다.\n82. 단계 82: `src/step-82.mjs`를 고친다.\n83. 단계 83: `src/step-83.mjs`를 고친다.\n84. 단계 84: `src/step-84.mjs`를 고친다.\n85. 단계 85: `src/step-85.mjs`를 고친다.\n86. 단계 86: `src/step-86.mjs`를 고친다.\n87. 단계 87: `src/step-87.mjs`를 고친다.\n88. 단계 88: `src/step-88.mjs`를 고친다.\n89. 단계 89: `src/step-89.mjs`를 고친다.\n90. 단계 90: `src/step-90.mjs`를 고친다.\n91. 단계 91: `src/step-91.mjs`를 고친다.\n92. 단계 92: `src/step-92.mjs`를 고친다.\n93. 단계 93: `src/step-93.mjs`를 고친다.\n94. 단계 94: `src/step-94.mjs`를 고친다.\n95. 단계 95: `src/step-95.mjs`를 고친다.\n96. 단계 96: `src/step-96.mjs`를 고친다.\n97. 단계 97: `src/step-97.mjs`를 고친다.\n98. 단계 98: `src/step-98.mjs`를 고친다.\n99. 단계 99: `src/step-99.mjs`를 고친다.\n100. 단계 100: `src/step-100.mjs`를 고친다.\n101. 단계 101: `src/step-101.mjs`를 고친다.\n102. 단계 102: `src/step-102.mjs`를 고친다.\n103. 단계 103: `src/step-103.mjs`를 고친다.\n104. 단계 104: `src/step-104.mjs`를 고친다.\n105. 단계 105: `src/step-105.mjs`를 고친다.\n106. 단계 106: `src/step-106.mjs`를 고친다.\n107. 단계 107: `src/step-107.mjs`를 고친다.\n108. 단계 108: `src/step-108.mjs`를 고친다.\n109. 단계 109: `src/step-109.mjs`를 고친다.\n110. 단계 110: `src/step-110.mjs`를 고친다.\n111. 단계 111: `src/step-111.mjs`를 고친다.\n112. 단계 112: `src/step-112.mjs`를 고친다.\n113. 단계 113: `src/step-113.mjs`를 고친다.\n114. 단계 114: `src/step-114.mjs`를 고친다.\n115. 단계 115: `src/step-115.mjs`를 고친다.\n116. 단계 116: `src/step-116.mjs`를 고친다.\n117. 단계 117: `src/step-117.mjs`를 고친다.\n118. 단계 118: `src/step-118.mjs`를 고친다.\n119. 단계 119: `src/step-119.mjs`를 고친다.\n120. 단계 120: `src/step-120.mjs`를 고친다.\n\n## 마지막 줄\n끝까지 보인다.";
const QUESTION = '각 장소의 3D 장면은 "확인"이 붙어 있습니다. 어떻게 확인받을까요?';
const jsonl = (entries) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
const at = (seconds) => new Date(Date.UTC(2026, 10, 1, 9, 0, seconds)).toISOString();
const assistant = (seconds, stop, content) => ({ type: "assistant", timestamp: at(seconds), message: { role: "assistant", stop_reason: stop, content } });
const result = (seconds, id, content, extra = {}) => ({ type: "user", timestamp: at(seconds), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] } });
await writeFile(join(project, `${SESSION}.jsonl`), jsonl([
  { type: "user", uuid: "u1", parentUuid: null, timestamp: at(0), message: { role: "user", content: "계획 세워줘" } },
  assistant(2, "tool_use", [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: join(work, "bot.mjs") } }]),
  result(3, "toolu_read", "export {}"),
  assistant(4, "tool_use", [
    { type: "text", text: "계획을 정리했습니다." },
    { type: "tool_use", id: "toolu_plan", name: "ExitPlanMode", input: { plan: PLAN, planFilePath: planFile } },
  ]),
  result(9, "toolu_plan", `User has approved your plan. You can now start coding.\n\nYour plan has been saved to: ${planFile}\n\n## Approved Plan:\n${PLAN}`),
  assistant(10, "tool_use", [{ type: "tool_use", id: "toolu_edit", name: "Edit", input: { file_path: join(work, "bot.mjs"), old_string: "export {}", new_string: "export const x = 1;" } }]),
  result(11, "toolu_edit", "ok"),
  assistant(12, "end_turn", [{ type: "text", text: "구현했습니다." }]),
  { type: "user", uuid: "u2", parentUuid: null, timestamp: at(20), message: { role: "user", content: "다음 장소" } },
  assistant(21, "tool_use", [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: { questions: [{ question: QUESTION, header: "연출 확인", multiSelect: false,
    options: [{ label: "장소마다 목업 먼저 (Recommended)", description: "목업을 보여 드리고 승인 뒤 구현합니다." }, { label: "첫 장소만 목업" }] }] } }]),
  result(25, "toolu_ask", `User has answered your questions: "${QUESTION}"="장소마다 목업 먼저 (Recommended)". You can now continue with these answers in mind.`),
  assistant(26, "tool_use", [{ type: "tool_use", id: "toolu_plan2", name: "ExitPlanMode", input: { plan: "# 목업 계획\n\n- 장소 하나" } }]),
  result(30, "toolu_plan2", "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n장소를 **두 개**로 늘려 줘", { is_error: true }),
  assistant(31, "end_turn", [{ type: "text", text: "두 개로 다시 세우겠습니다." }]),
]));

const snapshot = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
const claudePane = snapshot.panes.find((pane) => pane.pane_id === "w1:p1");
Object.assign(claudePane, { agent: "claude", cwd: work, agent_session: { agent: "claude", kind: "id", value: SESSION } });
snapshot.agents.find((agent) => agent.pane_id === "w1:p1").state = "done";

const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    setTimeout(() => options.onData("\x1b[?1049hready terminal\r\n$ "), 10);
    return { write() {}, resize() {}, pause() {}, resume() {}, exited: new Promise(() => {}), kill() {} };
  },
});
const herdr = { async snapshot() { return snapshot; }, async readPane() { return "$ "; }, async sendText() {}, async sendKeys() {} };
const { server } = createHerdrHttpServer({
  herdr,
  attachments,
  conversations: new ConversationService({ herdr, localStore: localTranscriptStore({ configDir }) }),
  logger: { info() {}, error() {} },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const shots = process.env.PLAN_CHAT_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const chat = page.locator('.chat-pane[data-pane-id="w1:p1"]');
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    if (mobile) await page.evaluate(() => document.querySelector("#sidebar-scrim")?.click());
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    if (await page.locator(".terminal-stage").getAttribute("data-lens") !== "chat") await showLens(page, "chat");
    await chat.locator(".chat-plan").first().waitFor({ state: "visible" });

    // The approved plan: whole, as Markdown, between the work around it.
    const turn = chat.locator(".chat-turn-agent").first();
    const order = await turn.evaluate((node) => [...node.children].map((child) => child.className.split(" ")[0]));
    assert.deepEqual(order.slice(0, 5), ["work-block", "markdown", "chat-plan", "work-block", "markdown"], "the plan sits between its work");
    const plan = turn.locator(".chat-plan");
    assert.equal(await turn.locator(".work-block .chat-plan").count(), 0, "the plan is not inside the work");
    assert.equal(await plan.locator(".chat-plan-state").textContent(), "Approved");
    assert.equal(await plan.locator(".chat-plan-body h4.md-h1").textContent(), "그룹방 답변 공개 판정");
    assert.equal(await plan.locator(".chat-plan-body strong").first().textContent(), "방에 바로");
    assert.equal(await plan.locator(".chat-plan-body ol > li").count(), 120, "every step of a plan longer than a tool input's page");
    assert.match(await plan.locator(".chat-plan-body").textContent(), /끝까지 보인다\./u);
    assert.doesNotMatch(await plan.textContent(), /\\n|"plan":/u, "no JSON");
    assert.match(await plan.locator(".chat-tool-file").textContent(), /serene-knitting-galaxy\.md$/u);
    assert.match(await turn.locator(".work-block-head").first().textContent(), /1 file read/u);
    assert.match(await turn.locator(".work-block-head").nth(1).textContent(), /1 edit/u);
    const overflow = await plan.evaluate((node) => node.scrollWidth - node.clientWidth);
    assert.ok(overflow <= 1, `the plan fits its width (${overflow}px over)`);
    if (shots) {
      await plan.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: join(shots, `plan-${mobile ? "phone" : "desktop"}.png`) });
    }

    // The question: asked, its choices, and the answer given; no raw result.
    const second = chat.locator(".chat-turn-agent").nth(1);
    const askRow = second.locator(".work-row", { hasText: "어떻게 확인받을까요" }).first();
    await askRow.locator(".work-row-head").click();
    const detail = second.locator(".work-row-detail").first();
    await detail.waitFor({ state: "visible" });
    assert.equal(await detail.locator(".chat-question").textContent(), QUESTION);
    assert.equal(await detail.locator(".chat-question-options > li").count(), 2);
    assert.match(await detail.locator(".chat-question-answer").textContent(), /^Answered: 장소마다 목업 먼저 \(Recommended\)$/u);
    assert.equal(await detail.locator(".chat-tool-output").count(), 0, "the answers are the result whole");
    assert.equal(await detail.locator("pre").count(), 0, "no JSON");

    // The plan turned down: what the user wrote back.
    const rejected = second.locator(".chat-plan");
    assert.equal(await rejected.locator(".chat-plan-state").textContent(), "Not approved");
    assert.equal(await rejected.locator(".chat-plan-feedback strong").textContent(), "두 개");
    if (shots) await second.screenshot({ path: join(shots, `question-and-rejected-${mobile ? "phone" : "desktop"}.png`) });
    assert.deepEqual(errors, []);
    console.log({ mobile, plan: true, between: true, question: true, rejected: true });
    await context.close();
  }
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
