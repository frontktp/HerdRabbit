// Browser check of the WBS lens: a pane whose foreground program is `wbs`
// (plan-status's TUI) offers WBS | Terminal in its header, and the WBS shows
// plan-status's own list: a gantt or a table on a desktop, Task cards, a
// Task's Steps and one Step's record on a phone. Runs against a fake herdr and
// a fake plan-status.mjs that prints test/fixtures/wbs-list.json (its times
// moved to end now). WBS_LENS_SCREENSHOTS=<folder> keeps pictures of each screen.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { showLens, waitForLensSwitch } from "./header-controls.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const shots = process.env.WBS_LENS_SCREENSHOTS || null;
if (shots) await mkdir(shots, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "herdrabbit-wbs-lens-"));
await mkdir(join(root, "scripts"));
const script = join(root, "scripts", "plan-status.mjs");

// The fixture's times, moved so its last activity is a minute ago.
const list = JSON.parse(await readFile(new URL("../test/fixtures/wbs-list.json", import.meta.url), "utf8"));
const recorded = Math.max(...list.map((task) => Date.parse(task.last_activity)));
const shift = Date.now() - 60_000 - recorded;
const moved = JSON.parse(JSON.stringify(list), (key, value) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u.test(value) ? new Date(Date.parse(value) + shift).toISOString() : value);
// One step blocked on a decision, with what it is about, to see red and its record.
const blockedTask = moved.find((task) => task.key === "demo-repo/task-6");
const decide = blockedTask.steps[5];
Object.assign(decide, {
  state: "BLOCKED", detail: "Pick the error shape the routes answer with.", verify: "Both routes answer the same shape; tests pass.",
  blocker: { type: "decision", reason: "Keep the old error codes or move to the new ones?", since: new Date(Date.now() - 25 * 60_000).toISOString() },
  flags: ["needs-decision"],
});
// and a pull request, to see its number, state and link beside the issue's
blockedTask.pull_request = { number: 106, state: "OPEN", url: "https://example.com/pull/106" };
blockedTask.attention = [{ step: decide.id, flag: "needs-decision" }, ...blockedTask.attention];
await writeFile(script, `process.stdout.write(${JSON.stringify(JSON.stringify(moved))});\n`);

const snapshot = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
const wbsPane = snapshot.panes.find((pane) => pane.pane_id === "w1:p1");
Object.assign(wbsPane, { agent: null, wbs: true, cwd: root });
for (const agent of snapshot.agents ?? []) if (agent.pane_id === "w1:p1") agent.agent = null;

const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    const pty = {
      options, exited: new Promise((resolve) => { exit = resolve; }),
      write() {}, resize() {}, pause() {}, resume() {},
      kill() { exit(); },
    };
    setTimeout(() => options.onData("\x1b[?1049hwbs tui\r\n"), 10);
    return pty;
  },
});
let listed = 0;
const herdr = {
  async snapshot() { return snapshot; },
  async readPane() { return "wbs tui\n"; },
  async sendText() {},
  async sendKeys() {},
  async paneScrollToBottom() { return { scroll: null }; },
  async paneProcessInfo(paneId) {
    if (paneId === "w1:p1") listed += 1;
    return { process_info: { foreground_processes: paneId === "w1:p1" ? [{ pid: 4242, argv: ["node", script] }] : [{ pid: 1, argv: ["bash"] }] } };
  },
};
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
// Each screen in both themes.
const shot = async (page, name) => {
  if (!shots) return;
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.waitForTimeout(300); // the theme's colour transitions
    await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
  }
};

try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    // the pane's Chat button is its WBS
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    assert.equal(await page.locator("#lens-chat").getAttribute("data-view"), "wbs");
    assert.equal(await page.locator("#lens-chat .lens-label").textContent(), "WBS");
    assert.match(await page.locator("#lens-chat").getAttribute("title"), /^Show the WBS/u);
    const stage = page.locator(".terminal-stage");
    // A pane never chosen for: the WBS on a phone, the terminal on a desktop.
    assert.equal(await stage.getAttribute("data-lens"), mobile ? "chat" : "terminal");
    if (!mobile) await showLens(page, "chat");
    const pane = page.locator('.wbs-pane[data-pane-id="w1:p1"]');
    await pane.waitFor({ state: "visible" });
    // read only: no composer over the WBS
    assert.equal(await page.locator(".input-composer").isVisible(), false, "the composer hides over the WBS");
    if (mobile) {
      // the phone's tab of this pane is named for its lens, with the WBS mark
      const tab = page.locator('#pane-tabs [data-pane-id="w1:p1"]');
      await tab.waitFor({ state: "visible" });
      assert.equal((await tab.innerText()).trim(), "WBS");
      assert.equal(await tab.locator(".agent-icon-wbs").count(), 1);
    }
    // every title went in as text
    assert.equal(await pane.locator("b").count(), 0, "no markup from the record");

    if (!mobile) {
      await pane.locator(".wbs-gantt").waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-gantt-row.is-task").count(), list.length);
      assert.equal(await pane.locator(".wbs-now").count(), 1);
      assert.ok(await pane.locator(".wbs-bar.is-done").count() > 10);
      assert.equal(await pane.locator(".wbs-bar.is-stop").count(), 1, "the blocked step is red from where it stopped");
      // today's bars are not squeezed by the finished task: the newest in-progress bar is wide enough to see
      const widths = await pane.locator(".wbs-bar.is-run").evaluateAll((bars) => bars.map((bar) => bar.getBoundingClientRect().width));
      assert.ok(widths.length >= 1 && Math.max(...widths) > 20, `run bars: ${widths}`);
      // the issue's number and the pull request's, small beside the name: links, since the name is a separate button
      const task2Refs = pane.locator('.wbs-gantt-row.is-task:has([data-key="demo-repo/task-2"]) .wbs-refs');
      assert.equal((await task2Refs.locator(".wbs-ref").allInnerTexts()).join(" "), "#2 PR #102");
      assert.equal(await task2Refs.locator("a.is-issue").getAttribute("href"), "https://example.com/issues/2");
      assert.equal(await task2Refs.locator("a.is-pr").getAttribute("href"), "https://example.com/pull/102");
      assert.equal(await pane.locator(".wbs-gantt .wbs-ref.is-pr").count(), 4, "a Task with no pull request shows none");
      assert.equal(await pane.locator(".wbs-gantt .wbs-ref.is-pr.tone-done").innerText(), "PR #101");
      assert.equal(await pane.locator(".wbs-gantt .wbs-ref.is-pr.tone-stop").innerText(), "PR #103");
      assert.equal(await pane.locator(".wbs-gantt .wbs-plan-open a").count(), 0, "no link inside a button");
      // the numbers give way before a Task's name does: every name keeps room for a few words
      const nameWidths = await pane.locator(".wbs-gantt-row.is-task .wbs-plan-open").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
      assert.ok(nameWidths.every((width) => width >= 100), `name widths ${nameWidths}`);
      // the numbers are never hidden: every Task row with an issue or pull request shows them, with width
      for (const view of ["gantt", "table"]) {
        if (view === "table") { await pane.locator('.settings-choice[data-mode="table"]').click(); await pane.locator(".wbs-table").waitFor({ state: "visible" }); }
        const rows = await pane.locator(view === "gantt" ? ".wbs-gantt-row.is-task" : ".wbs-table tbody tr.is-task").evaluateAll((nodes, which) => nodes.map((row) => ({
          key: row.querySelector("[data-key]")?.dataset.key,
          refs: [...row.querySelectorAll(".wbs-ref")].map((ref) => { const box = ref.getBoundingClientRect(); const clip = ref.closest(which === "gantt" ? ".wbs-gantt-label" : "th").getBoundingClientRect(); return { text: ref.textContent, width: box.width, inside: box.right <= clip.right + 1 && getComputedStyle(ref).visibility !== "hidden" && getComputedStyle(ref.parentElement).display !== "none" }; }),
        })), view);
        assert.equal(rows.length, list.length);
        for (const row of rows) {
          const task = moved.find((item) => item.key === row.key);
          const want = (/\/issues\/\d+/u.test(task.task?.issue_url ?? "") ? 1 : 0) + (task.pull_request ? 1 : 0);
          assert.equal(row.refs.length, want, `${view} ${row.key} refs`);
          for (const ref of row.refs) assert.ok(ref.width > 0 && ref.inside, `${view} ${row.key} shows ${ref.text}: ${JSON.stringify(ref)}`);
        }
        if (view === "table") await pane.locator('.settings-choice[data-mode="gantt"]').click();
        await pane.locator(view === "gantt" ? ".wbs-gantt" : ".wbs-gantt").waitFor({ state: "visible" });
      }
      await shot(page, "desktop-gantt");
      // the gantt's time: zoom in, move earlier, a key, back to automatic
      const width = pane.locator(".wbs-zoom-width");
      const ticks = () => pane.locator(".wbs-tick").allInnerTexts();
      const autoWidth = await width.innerText();
      const autoTicks = await ticks();
      await pane.locator('.wbs-zoom-button[data-mode="in"]').click();
      assert.notEqual(await width.innerText(), autoWidth, "zoomed in");
      await pane.locator('.wbs-zoom-button[data-mode="earlier"]').click();
      assert.notDeepEqual(await ticks(), autoTicks, "moved earlier");
      await shot(page, "desktop-gantt-zoomed");
      await pane.locator(".wbs-gantt-row.is-task .wbs-plan-open").first().focus();
      await page.keyboard.press("0");
      assert.equal(await width.innerText(), autoWidth, "0 goes back to the automatic range");
      assert.deepEqual(await ticks(), autoTicks);
      await pane.locator(`.wbs-step-open[data-key="demo-repo/task-6"][data-step="${decide.id}"]`).click();
      await pane.locator(".wbs-side .wbs-step-title").waitFor({ state: "visible" });
      assert.match(await pane.locator(".wbs-side").innerText(), /Keep the old error codes/u);
      await shot(page, "desktop-gantt-step");
      await pane.locator(".wbs-side .wbs-close").click();
      await pane.locator(".wbs-side").waitFor({ state: "hidden" });
      await pane.locator('.settings-choice[data-mode="table"]').click();
      await pane.locator(".wbs-table").waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-table tbody tr.is-task").count(), list.length);
      assert.equal(await pane.locator(".wbs-table .wbs-ref.is-pr").count(), 4);
      assert.equal(await pane.locator('.wbs-table tr.is-task:has([data-key="demo-repo/task-2"]) a.is-pr').getAttribute("href"), "https://example.com/pull/102");
      await shot(page, "desktop-table");
      // a Task row folds its Steps away and opens them again; a Step opens its record beside the table
      const task6 = pane.locator('.wbs-table .wbs-task-toggle[data-key="demo-repo/task-6"]');
      const task6Steps = pane.locator('.wbs-table .wbs-step-open[data-key="demo-repo/task-6"]');
      assert.equal(await task6.getAttribute("aria-expanded"), "true");
      assert.equal(await task6Steps.count(), blockedTask.steps.length);
      await task6.click();
      assert.equal(await task6.getAttribute("aria-expanded"), "false");
      assert.equal(await task6Steps.count(), 0);
      await task6.focus();
      await page.keyboard.press("Enter");
      assert.equal(await task6.getAttribute("aria-expanded"), "true");
      await pane.locator(`.wbs-table .wbs-step-open[data-key="demo-repo/task-6"][data-step="${decide.id}"]`).click();
      await pane.locator(".wbs-side .wbs-step-title").waitFor({ state: "visible" });
      assert.match(await pane.locator(".wbs-side").innerText(), /Keep the old error codes/u);
      assert.ok(await pane.locator(".wbs-table").isVisible(), "the table stays beside the record");
      await shot(page, "desktop-table-step");
      // a Story's name opens its plan; a Task in it opens the Task's plan, and a Step there its record
      await pane.locator(".wbs-side .wbs-close").click();
      await pane.locator('.settings-choice[data-mode="gantt"]').click();
      await pane.locator(".wbs-gantt").waitFor({ state: "visible" });
      await pane.locator(`.wbs-gantt .wbs-story-open[data-story=${JSON.stringify(blockedTask.story)}]`).click();
      await pane.locator('.wbs-side[aria-label="Story plan"] .wbs-plan-item').first().waitFor({ state: "visible" });
      const storyTasks = list.filter((task) => task.story === blockedTask.story);
      assert.equal(await pane.locator(".wbs-side .wbs-plan-item").count(), storyTasks.length);
      await shot(page, "desktop-story-plan");
      await pane.locator('.wbs-side .wbs-plan-item[data-key="demo-repo/task-6"]').click();
      await pane.locator('.wbs-side[aria-label="Task plan"]').waitFor({ state: "visible" });
      const plan = await pane.locator(".wbs-side").innerText();
      for (const words of ["Intent", blockedTask.intent, "Pick the error shape", "Done when: Both routes answer"]) {
        assert.ok(plan.includes(words), `the task plan shows ${words}`);
      }
      assert.equal(await pane.locator(".wbs-side .wbs-plan-step").count(), blockedTask.steps.length);
      assert.equal(await pane.locator('.wbs-side a.wbs-ref.is-pr').getAttribute("href"), "https://example.com/pull/106");
      assert.equal(await pane.locator(".wbs-side a.wbs-link").first().innerText(), "Issue #6");
      await shot(page, "desktop-task-plan");
      await pane.locator(`.wbs-side .wbs-plan-step-open[data-step="${decide.id}"]`).click();
      await pane.locator('.wbs-side[aria-label="Step"] .wbs-step-title').waitFor({ state: "visible" });
      await pane.locator(".wbs-side .wbs-back").click();
      await pane.locator('.wbs-side[aria-label="Task plan"]').waitFor({ state: "visible" });
      // the arrow and the name are two buttons: the name leaves the rows folded as they were
      const arrow = pane.locator('.wbs-gantt .wbs-task-toggle[data-key="demo-repo/task-6"]');
      const expanded = await arrow.getAttribute("aria-expanded");
      await pane.locator('.wbs-gantt .wbs-plan-open[data-key="demo-repo/task-6"]').click();
      assert.equal(await arrow.getAttribute("aria-expanded"), expanded);
      await pane.locator(".wbs-side .wbs-close").click();
      // the lens is polled only while shown: switching to the terminal stops it
      await showLens(page, "terminal");
      const before = listed;
      await page.waitForTimeout(6_000);
      assert.ok(listed - before <= 1, `polled ${listed - before} times while hidden`);
    } else {
      await pane.locator(".wbs-card").first().waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-card").count(), list.length);
      assert.equal(await pane.locator(".wbs-gantt").count(), 0);
      // a phone's rows answer a finger: 44px and more
      const heights = await pane.locator(".wbs-card").evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().height));
      assert.ok(heights.every((height) => height >= 44), `card heights ${heights}`);
      // nothing wider than the screen
      assert.ok(await pane.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), "the cards fit the width");
      // a card is one button: the numbers are text there, and the links are in the Task's own screen
      assert.equal(await pane.locator(".wbs-card .wbs-ref.is-pr").count(), 4);
      assert.equal(await pane.locator(".wbs-card a").count(), 0, "no link inside a button");
      assert.equal((await pane.locator('.wbs-card[data-key="demo-repo/task-2"] .wbs-ref').allInnerTexts()).join(" "), "#2 PR #102");
      await shot(page, "phone-cards");
      await pane.locator('.wbs-card[data-key="demo-repo/task-6"]').click();
      await pane.locator(".wbs-step-row").first().waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-step-row").count(), blockedTask.steps.length);
      assert.equal(await pane.locator(".wbs-task-meta a.wbs-ref.is-pr").getAttribute("href"), "https://example.com/pull/106");
      await shot(page, "phone-steps");
      // the Task's intent sits over its Steps, and "Plan" opens every Step's details
      assert.equal(await pane.locator(".wbs-task .wbs-intent").innerText(), blockedTask.intent);
      await pane.locator(".wbs-plan-toggle").click();
      await pane.locator(".wbs-plan-step").first().waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-plan-step").count(), blockedTask.steps.length);
      assert.ok(await pane.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), "the plan fits the width");
      await shot(page, "phone-task-plan");
      await pane.locator(".wbs-plan-toggle").click();
      await pane.locator(`.wbs-step-row[data-step="${decide.id}"]`).click();
      await pane.locator(".wbs-step-title").waitFor({ state: "visible" });
      const detail = await pane.locator(".wbs-step").innerText();
      for (const words of ["Blocked because", "Keep the old error codes", "Pick the error shape", "Both routes answer", "Record"]) {
        assert.ok(detail.includes(words), `the step shows ${words}`);
      }
      await shot(page, "phone-step");
      await pane.locator(".wbs-back").click();
      await pane.locator(".wbs-step-row").first().waitFor({ state: "visible" });
      await pane.locator(".wbs-back").click();
      await pane.locator(".wbs-card").first().waitFor({ state: "visible" });
      // a Story's heading opens its plan, and back returns to the cards
      await pane.locator(".wbs-story-open").first().click();
      await pane.locator(".wbs-plan-item").first().waitFor({ state: "visible" });
      assert.equal(await pane.locator(".wbs-plan-item").count(), list.filter((task) => task.story === list[0].story).length);
      await pane.locator(".wbs-back").click();
      await pane.locator(".wbs-card").first().waitFor({ state: "visible" });
    }
    // the Terminal lens has its composer back
    await showLens(page, "terminal");
    await page.waitForFunction(() => document.querySelector(".terminal-stage").dataset.lens === "terminal");
    assert.equal(await page.locator(".input-composer").isVisible(), true, "the composer is back over the terminal");
    assert.deepEqual(errors, []);
    console.log({ mobile, wbsButton: true, shown: true, composerHidden: true });
    await context.close();
  }
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
