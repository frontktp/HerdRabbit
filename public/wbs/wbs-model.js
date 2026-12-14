// What the WBS lens draws, worked out from plan-status's `list --json` (one
// entry per Task: its Story, Steps, progress and the flags plan-status set).
// Pure functions only: the view (wbs-view.js) turns these into elements.
// Which Step is stalled, long, blocked or failed is plan-status's own call,
// read from `flags` and `attention`; nothing here judges it again.

// plan-status's lifecycle words (its own, in Korean): in progress, finished,
// stopped (the worktree is gone). Written as escapes: the page's copy is English.
const LIFECYCLE_ACTIVE = "\u{C9C4}\u{D589}";
const LIFECYCLE_DONE = "\u{C885}\u{B8CC}";
const LIFECYCLE_STOPPED = "\u{C911}\u{B2E8}";

const MINUTE = 60_000;

export const FLAG_LABELS = Object.freeze({
  "needs-decision": "Needs decision",
  stalled: "Stalled",
  failed: "Failed",
  blocked: "Blocked",
  long: "Long-running",
});
// The flags that stop the work (plan-status's CRITICAL_FLAGS): drawn as danger.
const CRITICAL_FLAGS = new Set(["needs-decision", "failed", "blocked"]);

const array = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value : "");
const time = (value) => {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

export function flagLabel(flag) {
  return FLAG_LABELS[flag] ?? String(flag ?? "");
}

// "danger" for a flag that stops the work, "warning" for the rest.
export function flagTone(flag) {
  return CRITICAL_FLAGS.has(flag) ? "danger" : "warning";
}

export function isActiveTask(task) {
  return task?.lifecycle === LIFECYCLE_ACTIVE;
}

export function lifecycleLabel(task) {
  if (task?.lifecycle === LIFECYCLE_ACTIVE) return "In progress";
  if (task?.lifecycle === LIFECYCLE_DONE) return "Finished";
  if (task?.lifecycle === LIFECYCLE_STOPPED) return "Stopped";
  return "";
}

export function taskTitle(task) {
  return text(task?.task?.title) || text(task?.key) || "Untitled task";
}

// The Task's issue link, when it is a web address.
export function taskLink(task) {
  const raw = text(task?.task?.issue_url);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// The Task's issue number, from an issue link (/issues/N). A pull request link
// (/pull/N) or any other address has none.
export function taskIssueNumber(task) {
  const link = taskLink(task);
  if (!link) return null;
  const match = /\/issues\/(\d+)\/?$/u.exec(new URL(link).pathname);
  return match ? Number(match[1]) : null;
}

const PR_STATES = { OPEN: "Open", CLOSED: "Closed", MERGED: "Merged" };
const PR_TONES = { OPEN: "run", CLOSED: "stop", MERGED: "done" };

// The Task's pull request (plan-status's `pull_request`: { number, state, url },
// or null; output from before it existed has none): its number, the state's
// label and tone ("done" merged, "run" open, "stop" closed), and its link when
// that is a web address. A state other than those three has no label and the
// tone "unknown" (drawn in the muted colour, as a bare "PR #N").
export function taskPullRequest(task) {
  const pr = task?.pull_request;
  if (!pr || typeof pr !== "object" || !Number.isInteger(pr.number) || pr.number <= 0) return null;
  const state = text(pr.state).toUpperCase();
  let url = null;
  try {
    const parsed = new URL(text(pr.url));
    if (parsed.protocol === "https:" || parsed.protocol === "http:") url = parsed.href;
  } catch { /* no link */ }
  return { number: pr.number, state, label: PR_STATES[state] ?? "", tone: PR_TONES[state] ?? "unknown", url };
}

export function taskSteps(task) {
  return array(task?.steps).filter((step) => step && typeof step === "object");
}

// done, run (in progress), stop (blocked or failed) or pending (not started).
export function stepTone(step) {
  switch (step?.state) {
    case "DONE": return "done";
    case "IN_PROGRESS": return "run";
    case "BLOCKED":
    case "FAILED": return "stop";
    default: return "pending";
  }
}

const STATE_LABELS = { DONE: "Done", IN_PROGRESS: "In progress", BLOCKED: "Blocked", FAILED: "Failed", PENDING: "Not started" };
const STATE_SYMBOLS = { DONE: "✓", IN_PROGRESS: "▶", BLOCKED: "■", FAILED: "✕", PENDING: "○" };

export function stepStateLabel(step) {
  return STATE_LABELS[step?.state] ?? (text(step?.state) || "Not started");
}

export function stepSymbol(step) {
  return STATE_SYMBOLS[step?.state] ?? STATE_SYMBOLS.PENDING;
}

// How long the Step took, or has run so far, in minutes (plan-status's own count).
export function stepMinutes(step) {
  for (const value of [step?.took_minutes, step?.elapsed_minutes]) {
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

// "45m", "2h 5m", "1d 3h".
export function formatMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return "";
  const whole = Math.round(minutes);
  if (whole < 60) return `${whole}m`;
  if (whole < 1440) {
    const rest = whole % 60;
    return rest ? `${Math.floor(whole / 60)}h ${rest}m` : `${whole / 60}h`;
  }
  const hours = Math.floor((whole % 1440) / 60);
  return hours ? `${Math.floor(whole / 1440)}d ${hours}h` : `${Math.floor(whole / 1440)}d`;
}

// The Step being worked on (in progress, blocked or failed), else the next one
// not started, else null (every Step is done).
export function currentStep(task) {
  const steps = taskSteps(task);
  return steps.find((step) => ["IN_PROGRESS", "BLOCKED", "FAILED"].includes(step.state))
    ?? steps.find((step) => step.state !== "DONE")
    ?? null;
}

export function taskProgress(task) {
  const steps = taskSteps(task);
  const done = Number.isFinite(task?.progress?.done) ? task.progress.done : steps.filter((step) => step.state === "DONE").length;
  const total = Number.isFinite(task?.progress?.total) ? task.progress.total : steps.length;
  return { done, total, text: `${done}/${total}` };
}

// What needs a look, as plan-status listed it ({ step, flag }), with the
// Step's title and how it reads.
export function taskAttention(task) {
  const titles = new Map(taskSteps(task).map((step) => [step.id, text(step.title)]));
  return array(task?.attention).filter((item) => item && typeof item.flag === "string").map((item) => ({
    step: text(item.step),
    stepTitle: titles.get(item.step) ?? "",
    flag: item.flag,
    label: flagLabel(item.flag),
    tone: flagTone(item.flag),
  }));
}

// The Task's colour: danger when a flag stops it, warning for any other
// flag, done when finished, else run.
export function taskTone(task) {
  const attention = taskAttention(task);
  if (attention.some((item) => item.tone === "danger")) return "danger";
  if (attention.length) return "warning";
  if (task?.lifecycle === LIFECYCLE_DONE) return "done";
  return "run";
}

// The Tasks by Story, in the order the list has them. Tasks with no Story
// come in a group of their own (story null).
export function storyGroups(tasks) {
  const groups = new Map();
  for (const task of array(tasks)) {
    if (!task || typeof task !== "object") continue;
    const story = text(task.story) || null;
    if (!groups.has(story)) groups.set(story, { story, tasks: [] });
    groups.get(story).tasks.push(task);
  }
  return [...groups.values()];
}

// The spans a Step's bar is drawn with, from the times plan-status recorded
// only: done from start to finish, in progress from start to now, blocked or
// failed from start to the stop (run) and from the stop to now (stop). A Step
// not started has none; no time is guessed.
export function stepSegments(step, now) {
  const started = time(step?.started_at);
  switch (step?.state) {
    case "DONE": {
      const finished = time(step.finished_at);
      return started !== null && finished !== null ? [{ start: started, end: Math.max(started, finished), tone: "done" }] : [];
    }
    case "IN_PROGRESS":
      return started !== null ? [{ start: started, end: Math.max(started, now), tone: "run" }] : [];
    case "BLOCKED":
    case "FAILED": {
      const stopped = time(step.blocker?.since) ?? time(step.failed_at) ?? now;
      const segments = [];
      if (started !== null && started < stopped) segments.push({ start: started, end: stopped, tone: "run" });
      segments.push({ start: stopped, end: Math.max(now, stopped), tone: "stop" });
      return segments;
    }
    default:
      return [];
  }
}

export function taskSpan(task, now) {
  const segments = taskSteps(task).flatMap((step) => stepSegments(step, now));
  if (!segments.length) return null;
  return { start: Math.min(...segments.map((s) => s.start)), end: Math.max(...segments.map((s) => s.end)) };
}

const MIN_RANGE = 30 * MINUTE;
// How far back the gantt opens at most: a Step left running for days (an
// imported Task) is cut at the left edge rather than squeezing today's bars.
const RECENT = 24 * 60 * MINUTE;

// The time the gantt opens on: from the first recorded start of the Tasks in
// progress (within the last day) to now, so an old finished Task, or a Step
// left running for days, does not squeeze today's bars. With none in
// progress, every Task's recorded time. A little room is left after now so
// its line is not on the edge.
export function ganttRange(tasks, now) {
  const list = array(tasks);
  const active = list.filter(isActiveTask);
  const segments = (active.length ? active : list).flatMap((task) => taskSteps(task).flatMap((step) => stepSegments(step, now)));
  const starts = segments.map((segment) => segment.start);
  const recent = active.length ? starts.filter((at) => at >= now - RECENT) : starts;
  let start = recent.length ? Math.min(...recent) : starts.length ? Math.max(...starts) : now - MIN_RANGE;
  let end = Math.max(now, ...segments.map((segment) => segment.end));
  if (end - start < MIN_RANGE) start = end - MIN_RANGE;
  end += Math.max(2 * MINUTE, (end - start) * 0.03);
  return { start, end };
}

// The widths the gantt zooms through (as plan-status's TUI steps its scale).
export const GANTT_WIDTHS = Object.freeze([30, 60, 180, 360, 720, 1440, 4320, 10080].map((minutes) => minutes * MINUTE));
// How far one move goes: this share of the width shown.
const MOVE_SHARE = 0.25;

// The time shown: the automatic range (ganttRange) unless the user zoomed
// (`width`: one of GANTT_WIDTHS) or moved (`shift`: moves, minus earlier).
// A zoomed range ends where the automatic one does, so now stays in sight
// until it is moved.
export function viewRange(auto, { width = null, shift = 0 } = {}) {
  const span = Number.isFinite(width) && width > 0 ? width : auto.end - auto.start;
  const end = auto.end + (Number.isFinite(shift) ? shift : 0) * span * MOVE_SHARE;
  return { start: end - span, end };
}

// The next width zooming in (smaller) or out (larger) from the one shown;
// null when there is none further.
export function nextWidth(shown, direction) {
  if (direction === "in") return [...GANTT_WIDTHS].reverse().find((width) => width < shown - MINUTE) ?? null;
  return GANTT_WIDTHS.find((width) => width > shown + MINUTE) ?? null;
}

// "30m", "6h", "3d", "1w": the width shown.
export function widthLabel(span) {
  const minutes = Math.round(span / MINUTE);
  if (minutes >= 10080 && minutes % 10080 === 0) return `${minutes / 10080}w`;
  return formatMinutes(minutes);
}

// Where a span sits on the gantt, as fractions of its width (0..1), clipped to
// the range; null when it is wholly outside.
export function placeSpan(range, start, end) {
  const width = range.end - range.start;
  if (!(width > 0) || end < range.start || start > range.end) return null;
  const left = Math.max(0, (start - range.start) / width);
  const right = Math.min(1, (end - range.start) / width);
  return { left, width: Math.max(0, right - left) };
}

const TICK_MINUTES = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080];
const pad2 = (n) => String(n).padStart(2, "0");

// Marks along the time axis: at most `most` of them, on round local times
// ("14:30"; whole days as "12-14").
export function timeTicks(range, most = 6) {
  const span = range.end - range.start;
  if (!(span > 0)) return [];
  const minutes = TICK_MINUTES.find((step) => span / (step * MINUTE) <= most) ?? TICK_MINUTES.at(-1);
  const step = minutes * MINUTE;
  const first = new Date(range.start);
  first.setSeconds(0, 0);
  if (minutes >= 1440) {
    first.setHours(0, 0);
  } else if (minutes >= 60) {
    first.setMinutes(0);
    first.setHours(Math.floor(first.getHours() / (minutes / 60)) * (minutes / 60));
  } else {
    first.setMinutes(Math.floor(first.getMinutes() / minutes) * minutes);
  }
  const ticks = [];
  for (let at = first.getTime(); at <= range.end; at += step) {
    if (at < range.start) continue;
    const date = new Date(at);
    ticks.push({
      at,
      left: (at - range.start) / span,
      label: minutes >= 1440 ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` : `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    });
  }
  return ticks;
}

// A clock time for the record ("14:05", or "12-13 14:05" another day).
export function clockText(value, now) {
  const at = time(value);
  if (at === null) return "";
  const date = new Date(at);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return date.toDateString() === new Date(now).toDateString() ? clock : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

const BLOCKER_TYPES = { decision: "Needs a decision", dependency: "Waiting on another step", external: "Waiting on something outside", error: "Error" };

// Why a Step is blocked: { kind, reason }, or null.
export function blockerText(blocker) {
  if (!blocker || typeof blocker !== "object") return null;
  return { kind: BLOCKER_TYPES[blocker.type] ?? text(blocker.type), reason: text(blocker.reason) };
}
