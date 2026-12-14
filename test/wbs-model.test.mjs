import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  blockerText, clockText, currentStep, flagLabel, flagTone, formatMinutes, ganttRange, isActiveTask, lifecycleLabel,
  placeSpan, stepMinutes, stepSegments, stepStateLabel, stepSymbol, stepTone, storyGroups, taskAttention, taskIssueNumber, taskLink, taskPullRequest,
  taskProgress, taskSpan, taskTitle, taskTone, timeTicks, viewRange, nextWidth, widthLabel, GANTT_WIDTHS,
} from "../public/wbs/wbs-model.js";

const LIST = JSON.parse(await readFile(new URL("./fixtures/wbs-list.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-12-14T06:10:30.000Z");
const MINUTE = 60_000;
const at = (minutes) => new Date(NOW + minutes * MINUTE).toISOString();

test("plan-status's lifecycle words read as in progress, finished and stopped", () => {
  assert.equal(isActiveTask({ lifecycle: "진행" }), true);
  assert.equal(isActiveTask({ lifecycle: "종료" }), false);
  assert.equal(lifecycleLabel({ lifecycle: "진행" }), "In progress");
  assert.equal(lifecycleLabel({ lifecycle: "종료" }), "Finished");
  assert.equal(lifecycleLabel({ lifecycle: "중단" }), "Stopped");
  assert.equal(lifecycleLabel({}), "");
  assert.deepEqual(LIST.map(isActiveTask), [false, true, true, true, true, true, true, true, true]);
});

test("a step's bar is drawn from recorded times only", () => {
  assert.deepEqual(stepSegments({ state: "DONE", started_at: at(-60), finished_at: at(-30) }, NOW), [{ start: NOW - 60 * MINUTE, end: NOW - 30 * MINUTE, tone: "done" }]);
  assert.deepEqual(stepSegments({ state: "IN_PROGRESS", started_at: at(-20) }, NOW), [{ start: NOW - 20 * MINUTE, end: NOW, tone: "run" }]);
  // blocked: it ran until it stopped, and has stood since
  assert.deepEqual(stepSegments({ state: "BLOCKED", started_at: at(-50), blocker: { type: "decision", since: at(-10), reason: "pick one" } }, NOW), [
    { start: NOW - 50 * MINUTE, end: NOW - 10 * MINUTE, tone: "run" },
    { start: NOW - 10 * MINUTE, end: NOW, tone: "stop" },
  ]);
  // blocked before it started: only the stop
  assert.deepEqual(stepSegments({ state: "BLOCKED", blocker: { since: at(-5) } }, NOW), [{ start: NOW - 5 * MINUTE, end: NOW, tone: "stop" }]);
  assert.deepEqual(stepSegments({ state: "FAILED", started_at: at(-8), failed_at: at(-3) }, NOW).map((s) => s.tone), ["run", "stop"]);
  // not started, or no time recorded: no bar
  assert.deepEqual(stepSegments({ state: "PENDING" }, NOW), []);
  assert.deepEqual(stepSegments({ state: "DONE", started_at: null, finished_at: at(-1) }, NOW), []);
  assert.deepEqual(stepSegments({ state: "IN_PROGRESS", started_at: "garbage" }, NOW), []);
});

test("the gantt opens on the tasks in progress, from their first start to now", () => {
  const range = ganttRange(LIST, NOW);
  assert.ok(range.end > NOW, "room after now");
  assert.ok(range.end - NOW < (NOW - range.start) * 0.1);

  const old = { lifecycle: "종료", steps: [{ id: "a", state: "DONE", started_at: at(-3 * 1440), finished_at: at(-3 * 1440 + 30) }] };
  const today = { lifecycle: "진행", steps: [{ id: "b", state: "IN_PROGRESS", started_at: at(-90) }] };
  const both = ganttRange([old, today], NOW);
  assert.equal(both.start, NOW - 90 * MINUTE, "an old finished task does not squeeze today's bars");
  // a step left running for days is cut at the edge, not stretching the range
  const stale = { lifecycle: "진행", steps: [{ id: "c", state: "IN_PROGRESS", started_at: at(-5 * 1440) }] };
  assert.equal(ganttRange([stale, today], NOW).start, NOW - 90 * MINUTE);
  assert.equal(ganttRange(LIST, NOW).start, Date.parse("2026-12-14T00:15:50.686Z"), "the fixture's imported task from days ago is cut");
  // only that old step in progress: from its newest start
  assert.ok(ganttRange([stale], NOW).start === NOW - 5 * 1440 * MINUTE);
  // nothing in progress: every task's time
  assert.equal(ganttRange([old], NOW).start, NOW - 3 * 1440 * MINUTE);
  // nothing recorded at all, or only a moment: at least half an hour
  const empty = ganttRange([], NOW);
  assert.ok(empty.end - empty.start >= 30 * MINUTE && empty.start <= NOW - 30 * MINUTE);
  const brief = ganttRange([{ lifecycle: "진행", steps: [{ state: "IN_PROGRESS", started_at: at(-1) }] }], NOW);
  assert.ok(NOW - brief.start >= 30 * MINUTE - 1);
});

test("a span is placed as fractions of the range, clipped, or not at all outside it", () => {
  const range = { start: 0, end: 1000 };
  assert.deepEqual(placeSpan(range, 250, 500), { left: 0.25, width: 0.25 });
  assert.deepEqual(placeSpan(range, -500, 100), { left: 0, width: 0.1 });
  assert.deepEqual(placeSpan(range, 900, 5000), { left: 0.9, width: 0.09999999999999998 });
  assert.equal(placeSpan(range, -500, -1), null);
  assert.equal(placeSpan(range, 1001, 2000), null);
  assert.equal(placeSpan({ start: 5, end: 5 }, 5, 5), null);
});

test("time ticks fall on round local times, a handful of them", () => {
  const start = new Date(2026, 11, 14, 9, 7).getTime();
  const ticks = timeTicks({ start, end: start + 5 * 60 * MINUTE });
  assert.ok(ticks.length >= 2 && ticks.length <= 6, String(ticks.length));
  for (const tick of ticks) {
    assert.match(tick.label, /^\d\d:00$/u);
    assert.ok(tick.left >= 0 && tick.left <= 1);
  }
  const short = timeTicks({ start, end: start + 40 * MINUTE });
  assert.deepEqual(short.map((tick) => tick.label), ["09:10", "09:20", "09:30", "09:40"]);
  const days = timeTicks({ start, end: start + 4 * 1440 * MINUTE });
  assert.ok(days.every((tick) => /^\d\d-\d\d$/u.test(tick.label)));
  assert.deepEqual(timeTicks({ start: 1, end: 1 }), []);
});

test("a task reads as its title, progress, current step and what needs a look", () => {
  const task = LIST[5];
  assert.equal(taskTitle(task), "Task 6: 라우트 구현 <b>6</b>");
  assert.equal(taskTitle({ key: "repo/x" }), "repo/x");
  assert.equal(taskTitle({}), "Untitled task");
  assert.deepEqual(taskProgress(task), { done: 5, total: 8, text: "5/8" });
  assert.equal(currentStep(task).state, "IN_PROGRESS");
  assert.equal(currentStep(LIST[0]), null, "every step done");
  assert.equal(currentStep({ steps: [{ id: "a", state: "DONE" }, { id: "b", state: "PENDING" }] }).id, "b");
  assert.equal(taskLink(task), "https://example.com/issues/6");
  assert.equal(taskLink({ task: { issue_url: "javascript:alert(1)" } }), null);
  assert.equal(taskLink({ task: { issue_url: "not a url" } }), null);

  // the issue's number: from /issues/N only
  assert.equal(taskIssueNumber(task), 6);
  assert.equal(taskIssueNumber({ task: { issue_url: "https://github.com/o/r/issues/12/" } }), 12);
  assert.equal(taskIssueNumber({ task: { issue_url: "https://github.com/o/r/pull/12" } }), null, "a pull request link is not an issue");
  assert.equal(taskIssueNumber({ task: { issue_url: "javascript:alert(1)//issues/3" } }), null);
  assert.equal(taskIssueNumber({}), null);

  // the pull request: from plan-status's pull_request; older output has none
  assert.deepEqual(taskPullRequest({ pull_request: { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } }),
    { number: 7, state: "MERGED", label: "Merged", tone: "done", url: "https://github.com/o/r/pull/7" });
  assert.equal(taskPullRequest({ pull_request: { number: 8, state: "OPEN", url: null } }).url, null);
  assert.equal(taskPullRequest({ pull_request: { number: 8, state: "OPEN", url: "javascript:alert(1)" } }).url, null);
  assert.equal(taskPullRequest({ pull_request: { number: 9, state: "CLOSED" } }).tone, "stop");
  assert.deepEqual([taskPullRequest({ pull_request: { number: 9, state: "DRAFT" } }).label, taskPullRequest({ pull_request: { number: 9, state: "DRAFT" } }).tone], ["", "unknown"], "an unknown state has no label and its own tone");
  for (const none of [{}, { pull_request: null }, { pull_request: "7" }, { pull_request: { number: "7" } }, { pull_request: { number: 0 } }, null]) {
    assert.equal(taskPullRequest(none), null);
  }

  // attention is plan-status's own list, labelled
  const flagged = LIST.find((item) => item.attention.length === 2);
  const attention = taskAttention(flagged);
  assert.deepEqual(attention.map((item) => [item.step, item.flag, item.label, item.tone]), [
    [flagged.attention[0].step, "stalled", "Stalled", "warning"],
    [flagged.attention[1].step, "long", "Long-running", "warning"],
  ]);
  assert.equal(attention[0].stepTitle, flagged.steps.find((step) => step.id === flagged.attention[0].step).title);
  assert.equal(taskTone(flagged), "warning");
  assert.equal(taskTone({ attention: [{ step: "a", flag: "needs-decision" }], steps: [] }), "danger");
  assert.equal(taskTone(LIST[0]), "done");
  assert.equal(taskTone({ lifecycle: "진행", attention: [] }), "run");
  assert.equal(flagLabel("needs-decision"), "Needs decision");
  assert.equal(flagTone("failed"), "danger");
  assert.equal(flagTone("long"), "warning");
});

test("steps read as a symbol, a state, a tone and how long they took", () => {
  assert.deepEqual(["DONE", "IN_PROGRESS", "BLOCKED", "FAILED", "PENDING"].map((state) => [stepTone({ state }), stepSymbol({ state }), stepStateLabel({ state })]), [
    ["done", "✓", "Done"], ["run", "▶", "In progress"], ["stop", "■", "Blocked"], ["stop", "✕", "Failed"], ["pending", "○", "Not started"],
  ]);
  assert.equal(stepMinutes({ took_minutes: 55 }), 55);
  assert.equal(stepMinutes({ took_minutes: null, elapsed_minutes: 12 }), 12);
  assert.equal(stepMinutes({}), null);
  assert.deepEqual([0, 45, 60, 125, 1440, 1530].map(formatMinutes), ["0m", "45m", "1h", "2h 5m", "1d", "1d 1h"]);
  assert.equal(formatMinutes(null), "");
  assert.deepEqual(blockerText({ type: "decision", reason: "A or B" }), { kind: "Needs a decision", reason: "A or B" });
  assert.equal(blockerText(null), null);
  assert.equal(clockText(new Date(2026, 11, 14, 9, 5).toISOString(), new Date(2026, 11, 14, 18).getTime()), "09:05");
  assert.equal(clockText(new Date(2026, 11, 13, 9, 5).toISOString(), new Date(2026, 11, 14, 18).getTime()), "12-13 09:05");
});

test("tasks group by story in list order, the storyless apart", () => {
  const groups = storyGroups([...LIST, { key: "solo" }, null]);
  assert.deepEqual(groups.map((group) => [group.story, group.tasks.length]), [
    [null, 2], ["Story A: 데이터 API 전환", 7], ["Story B: 수집 성능 측정", 1],
  ]);
});

test("the gantt's time zooms through set widths and moves by a quarter of what shows", () => {
  const auto = { start: NOW - 300 * MINUTE, end: NOW + 10 * MINUTE };
  assert.deepEqual(viewRange(auto), auto, "untouched: the automatic range");
  assert.deepEqual(viewRange(auto, { width: 60 * MINUTE }), { start: auto.end - 60 * MINUTE, end: auto.end }, "zoomed: ends where the automatic one does");
  assert.deepEqual(viewRange(auto, { width: 60 * MINUTE, shift: -2 }), { start: auto.end - 90 * MINUTE, end: auto.end - 30 * MINUTE });
  assert.deepEqual(viewRange(auto, { shift: 1 }), { start: auto.start + 77.5 * MINUTE, end: auto.end + 77.5 * MINUTE }, "moved without a zoom keeps the width");
  assert.equal(nextWidth(310 * MINUTE, "in"), 180 * MINUTE);
  assert.equal(nextWidth(310 * MINUTE, "out"), 360 * MINUTE);
  assert.equal(nextWidth(360 * MINUTE, "out"), 720 * MINUTE, "a width shown already is passed");
  assert.equal(nextWidth(GANTT_WIDTHS[0], "in"), null);
  assert.equal(nextWidth(GANTT_WIDTHS.at(-1), "out"), null);
  assert.deepEqual([30, 60, 360, 1440, 4320, 10080].map((minutes) => widthLabel(minutes * MINUTE)), ["30m", "1h", "6h", "1d", "3d", "1w"]);
});
