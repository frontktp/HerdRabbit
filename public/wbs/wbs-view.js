// The WBS lens: a pane running `wbs` (plan-status's TUI) drawn from
// plan-status's own record (GET /api/panes/:id/wbs, src/wbs.mjs) instead of
// the terminal's characters. A wide screen shows a gantt (the default) or a
// table; a phone shows Task cards, a Task's Steps, and one Step's record.
// Read only: nothing here writes to the record.
//
// Every word from the record is put in as text, never as markup.
//
// createWbsView() makes one pane's view with the face the Chat lens gives its
// chats (chat-view.js): root, show, hide, refresh, destroy, visible. The chat
// lens places it where a conversation would go.
import {
  blockerText, clockText, currentStep, formatMinutes, ganttRange, isActiveTask, lifecycleLabel, placeSpan,
  stepMinutes, stepSegments, stepStateLabel, stepSymbol, stepTone, storyGroups, taskAttention, taskIssueNumber, taskLink, taskPullRequest,
  taskProgress, taskSpan, taskSteps, taskTitle, taskTone, timeTicks, viewRange, widthLabel, nextWidth,
} from "./wbs-model.js?v=1.4.75";

// How often the view on screen asks again.
export const WBS_REFRESH_MS = 5_000;
// Drawn again at least this often with unchanged data, so "now" moves on.
const REDRAW_MS = 60_000;
const NO_STORY = "No story";

function el(document, tag, { className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null && value !== false) node.setAttribute(name, value === true ? "" : String(value));
  }
  return node;
}

// The badges of what needs a look: one per flag (with the Step it is on).
function attentionBadges(document, task, { withStep = true } = {}) {
  const box = el(document, "span", { className: "wbs-badges" });
  const shown = new Set();
  for (const item of taskAttention(task)) {
    const word = withStep && item.step ? `${item.step}: ${item.label}` : item.label;
    if (shown.has(word)) continue;
    shown.add(word);
    box.append(el(document, "span", {
      className: item.tone === "danger" ? "ui-badge is-danger" : "ui-badge",
      text: word,
      attrs: { title: item.stepTitle ? `${item.stepTitle}: ${item.label}` : item.label },
    }));
  }
  return box;
}

function stepBadges(document, step) {
  const box = el(document, "span", { className: "wbs-badges" });
  for (const flag of Array.isArray(step?.flags) ? step.flags : []) {
    const item = taskAttention({ steps: [step], attention: [{ step: step.id, flag }] })[0];
    box.append(el(document, "span", { className: item.tone === "danger" ? "ui-badge is-danger" : "ui-badge", text: item.label }));
  }
  return box;
}

// One cell per Step, coloured by its state: the Task's stages at a glance.
export function stageBar(document, task) {
  const steps = taskSteps(task);
  const { text } = taskProgress(task);
  const bar = el(document, "span", { className: "wbs-stages", attrs: { role: "img", "aria-label": `${text} steps done` } });
  for (const step of steps) {
    bar.append(el(document, "span", { className: `wbs-stage is-${stepTone(step)}`, attrs: { title: `${step.title ?? step.id}: ${stepStateLabel(step)}` } }));
  }
  return bar;
}

function stepMark(document, step) {
  return el(document, "span", {
    className: `wbs-mark is-${stepTone(step)}`,
    text: stepSymbol(step),
    attrs: { role: "img", "aria-label": stepStateLabel(step), title: stepStateLabel(step) },
  });
}

// A Story's name opens its plan: the Tasks in it.
function storyHeading(document, story, tag = "h3") {
  const heading = el(document, tag, { className: "wbs-story" });
  heading.append(el(document, "button", {
    className: "wbs-story-open",
    text: story ?? NO_STORY,
    attrs: { type: "button", "data-action": "story", "data-story": story ?? "" },
  }));
  return heading;
}

// A Task's issue and pull request as the page shows them, one place for every
// screen: [{ kind, text, full, href, title }] ("#12" / "PR #34", and "Issue #12" /
// "PR #34 Merged" in full), the issue first. Nothing for a Task without them
// (older plan-status output has no pull_request). The state of a pull request
// is its tone's colour in a row, and its word in the Task's own screens.
function taskRefList(task) {
  const list = [];
  const issue = taskIssueNumber(task);
  const pr = taskPullRequest(task);
  if (issue !== null) list.push({ kind: "issue", text: `#${issue}`, full: `Issue #${issue}`, href: taskLink(task), title: `Issue #${issue}`, tone: "" });
  if (pr) {
    const text = `PR #${pr.number}`;
    list.push({ kind: "pr", text, full: pr.label ? `${text} ${pr.label}` : text, href: pr.url, title: pr.label ? `Pull request #${pr.number}, ${pr.label.toLowerCase()}` : `Pull request #${pr.number}`, tone: pr.tone });
  }
  return list;
}

// One of them as a link (when it has an address and links are allowed here:
// not inside a button) or as text. `full`: the words of the Task's own screens.
function refNode(document, ref, { links = true, full = false, className = "wbs-ref" } = {}) {
  const link = links && ref.href;
  return el(document, link ? "a" : "span", {
    className: `${className} is-${ref.kind}${ref.tone ? ` tone-${ref.tone}` : ""}`,
    text: full ? ref.full : ref.text,
    attrs: { href: link ? ref.href : null, target: link ? "_blank" : null, rel: link ? "noopener noreferrer" : null, title: ref.title, "aria-label": full ? null : ref.full === ref.text ? null : ref.title },
  });
}

// The small numbers beside a Task's name in a row or card. Links where the row
// is not itself a button; plain text inside one.
function taskRefs(document, task, { links = true } = {}) {
  const list = taskRefList(task);
  if (!list.length) return null;
  const refs = el(document, "span", { className: "wbs-refs" });
  for (const ref of list) refs.append(refNode(document, ref, { links }));
  return refs;
}

// The issue and pull request links of a Task's own screen, into its meta line.
// An issue link whose address has no /issues/N (a Notion page, say) is still
// there, as "Issue".
function appendTaskLinks(document, meta, task) {
  const list = taskRefList(task);
  const href = taskLink(task);
  if (href && !list.some((ref) => ref.kind === "issue")) list.unshift({ kind: "issue", text: "Issue", full: "Issue", href, title: "Issue", tone: "" });
  for (const ref of list) {
    if (ref.href || ref.kind === "pr") meta.append(refNode(document, ref, { full: true, className: "wbs-link wbs-ref" }));
  }
}

// A Task row's head: the arrow folds its Steps, the name opens its plan.
function taskHead(document, task, expanded) {
  const toggle = el(document, "button", {
    className: "wbs-task-toggle",
    text: expanded ? "▾" : "▸",
    attrs: { type: "button", "data-action": "toggle", "data-key": task.key, "aria-expanded": String(expanded), "aria-label": `Steps of ${taskTitle(task)}` },
  });
  const plan = el(document, "button", { className: "wbs-plan-open", attrs: { type: "button", "data-action": "plan", "data-key": task.key } });
  plan.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
  const refs = taskRefs(document, task);
  return refs ? [toggle, plan, refs] : [toggle, plan];
}

function percent(fraction) {
  return `${(fraction * 100).toFixed(3)}%`;
}

function placed(node, place) {
  node.style.setProperty("--wbs-left", percent(place.left));
  node.style.setProperty("--wbs-width", percent(place.width));
  return node;
}

// --- the gantt ---------------------------------------------------------------
// Story, Task and Step rows; Steps only under the Tasks open (`open`: keys).
// `zoom`: the user's width and moves (viewRange); none, the automatic range.
export function renderGantt(document, tasks, { now, open = new Set(), selected = null, zoom = null } = {}) {
  const range = viewRange(ganttRange(tasks, now), zoom ?? {});
  const gantt = el(document, "div", { className: "wbs-gantt" });
  const ticks = timeTicks(range);
  const head = el(document, "div", { className: "wbs-gantt-row is-axis" });
  const axis = el(document, "div", { className: "wbs-track" });
  for (const tick of ticks) {
    const mark = el(document, "span", { className: "wbs-tick", text: tick.label });
    mark.style.setProperty("--wbs-left", percent(tick.left));
    axis.append(mark);
  }
  head.append(el(document, "div", { className: "wbs-gantt-label", text: "Task / Step" }), axis);
  gantt.append(head);
  const grid = el(document, "div", { className: "wbs-gantt-lines", attrs: { "aria-hidden": "true" } });
  for (const tick of ticks) {
    const line = el(document, "span", { className: "wbs-gridline" });
    line.style.setProperty("--wbs-left", percent(tick.left));
    grid.append(line);
  }
  const nowAt = placeSpan(range, now, now);
  if (nowAt) {
    const line = el(document, "span", { className: "wbs-now", attrs: { title: "Now" } });
    line.style.setProperty("--wbs-left", percent(nowAt.left));
    grid.append(line);
  }
  gantt.append(grid);

  for (const group of storyGroups(tasks)) {
    const storyRow = el(document, "div", { className: "wbs-gantt-row is-story" });
    storyRow.append(storyHeading(document, group.story, "div"));
    gantt.append(storyRow);
    for (const task of group.tasks) {
      const expanded = open.has(task.key);
      const row = el(document, "div", { className: `wbs-gantt-row is-task tone-${taskTone(task)}` });
      const label = el(document, "div", { className: "wbs-gantt-label wbs-task-line is-task-label" });
      label.append(...taskHead(document, task, expanded), el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
      if (!isActiveTask(task) && lifecycleLabel(task)) label.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      // the Step each flag is on shows in its own row
      label.append(attentionBadges(document, task, { withStep: false }));
      // too narrow for the badges (see the CSS): a dot, and the flags in the row's title
      const flags = taskAttention(task);
      if (flags.length) {
        const words = [...new Set(flags.map((item) => item.label))].join(", ");
        label.setAttribute("title", words);
        label.append(el(document, "span", { className: `wbs-attention-dot${flags.some((item) => item.tone === "danger") ? " is-danger" : ""}`, attrs: { "aria-label": words } }));
      }
      const track = el(document, "div", { className: "wbs-track" });
      const span = taskSpan(task, now);
      const place = span && placeSpan(range, span.start, span.end);
      if (place) track.append(placed(el(document, "span", { className: "wbs-bar is-span" }), place));
      row.append(label, track);
      gantt.append(row);
      if (!expanded) continue;
      for (const step of taskSteps(task)) {
        const stepRow = el(document, "div", { className: `wbs-gantt-row is-step${selected?.key === task.key && selected?.step === step.id ? " is-selected" : ""}` });
        const stepLabel = el(document, "button", {
          className: "wbs-gantt-label wbs-step-open",
          attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id },
        });
        stepLabel.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
        const minutes = stepMinutes(step);
        if (minutes !== null) stepLabel.append(el(document, "span", { className: "wbs-count", text: formatMinutes(minutes) }));
        stepLabel.append(stepBadges(document, step));
        const stepTrack = el(document, "div", { className: "wbs-track" });
        for (const segment of stepSegments(step, now)) {
          const where = placeSpan(range, segment.start, segment.end);
          if (where) stepTrack.append(placed(el(document, "span", { className: `wbs-bar is-${segment.tone}` }), where));
        }
        stepRow.append(stepLabel, stepTrack);
        gantt.append(stepRow);
      }
    }
  }
  return gantt;
}

// --- the table -------------------------------------------------------------
// One row per Task; a Task pressed opens its Steps under it (`open`: keys, as
// the gantt's), and a Step pressed opens its record beside the table.
export function renderTable(document, tasks, { open = new Set(), selected = null } = {}) {
  const table = el(document, "table", { className: "wbs-table" });
  const head = el(document, "thead");
  const headRow = el(document, "tr");
  for (const name of ["Task", "Steps", "Current step", "Done", "Attention"]) headRow.append(el(document, "th", { text: name, attrs: { scope: "col" } }));
  head.append(headRow);
  table.append(head);
  for (const group of storyGroups(tasks)) {
    const body = el(document, "tbody");
    const storyRow = el(document, "tr", { className: "is-story" });
    const storyCell = el(document, "th", { attrs: { colspan: "5", scope: "colgroup" } });
    storyCell.append(storyHeading(document, group.story, "span"));
    storyRow.append(storyCell);
    body.append(storyRow);
    for (const task of group.tasks) {
      const expanded = open.has(task.key);
      const row = el(document, "tr", { className: `is-task tone-${taskTone(task)}` });
      const name = el(document, "th", { attrs: { scope: "row" } });
      const head = el(document, "span", { className: "wbs-task-line" });
      head.append(...taskHead(document, task, expanded));
      name.append(head);
      if (!isActiveTask(task) && lifecycleLabel(task)) head.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      const stages = el(document, "td");
      stages.append(stageBar(document, task));
      const current = currentStep(task);
      const currentCell = el(document, "td");
      const currentText = el(document, "span", { className: "wbs-current" });
      if (current) currentText.append(stepMark(document, current), el(document, "span", { text: current.title ?? current.id }));
      else currentText.append(el(document, "span", { className: "wbs-muted", text: "All steps done" }));
      currentCell.append(currentText);
      const attention = el(document, "td");
      attention.append(attentionBadges(document, task));
      row.append(name, stages, currentCell, el(document, "td", { className: "wbs-count", text: taskProgress(task).text }), attention);
      body.append(row);
      if (!expanded) continue;
      for (const step of taskSteps(task)) {
        const stepRow = el(document, "tr", { className: `is-step${selected?.key === task.key && selected?.step === step.id ? " is-selected" : ""}` });
        const cell = el(document, "td", { attrs: { colspan: "5" } });
        const button = el(document, "button", {
          className: "wbs-step-open",
          attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id },
        });
        button.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
        const minutes = stepMinutes(step);
        if (minutes !== null) button.append(el(document, "span", { className: "wbs-count", text: formatMinutes(minutes) }));
        button.append(stepBadges(document, step));
        cell.append(button);
        stepRow.append(cell);
        body.append(stepRow);
      }
    }
    table.append(body);
  }
  return table;
}

// --- a phone ----------------------------------------------------------------
// Task cards by Story: the current step, n/m, the stages and what needs a look.
export function renderCards(document, tasks) {
  const list = el(document, "div", { className: "wbs-cards" });
  for (const group of storyGroups(tasks)) {
    const section = el(document, "section", { className: "wbs-card-group" });
    section.append(storyHeading(document, group.story));
    const items = el(document, "ul", { className: "wbs-card-list" });
    for (const task of group.tasks) {
      const item = el(document, "li");
      const card = el(document, "button", { className: `wbs-card tone-${taskTone(task)}`, attrs: { type: "button", "data-action": "task", "data-key": task.key } });
      const top = el(document, "span", { className: "wbs-card-top" });
      top.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
      const cardRefs = taskRefs(document, task, { links: false });
      if (cardRefs) top.append(cardRefs);
      if (!isActiveTask(task) && lifecycleLabel(task)) top.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      const current = currentStep(task);
      const now = el(document, "span", { className: "wbs-card-current" });
      if (current) now.append(stepMark(document, current), el(document, "span", { text: current.title ?? current.id }));
      else now.append(el(document, "span", { className: "wbs-muted", text: "All steps done" }));
      const progress = el(document, "span", { className: "wbs-card-progress" });
      progress.append(stageBar(document, task), el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
      card.append(top, now, progress);
      if (taskAttention(task).length) card.append(attentionBadges(document, task));
      item.append(card);
      items.append(item);
    }
    section.append(items);
    list.append(section);
  }
  return list;
}

function backButton(document, text) {
  const button = el(document, "button", { className: "text-button wbs-back", attrs: { type: "button", "data-action": "back" } });
  button.append(el(document, "span", { text: "‹", attrs: { "aria-hidden": "true" } }), el(document, "span", { text }));
  return button;
}

// One Task's Steps: each with its state, how long it took, and its flags.
// Its title opens the Task's plan; "Plan" opens every Step's details here.
export function renderTaskSteps(document, task, { back = "Tasks", plan = false } = {}) {
  const box = el(document, "div", { className: "wbs-task" });
  if (back) box.append(backButton(document, back));
  const head = el(document, "div", { className: "wbs-task-head" });
  const title = el(document, "h3", { className: "wbs-task-title" });
  title.append(el(document, "button", { className: "wbs-plan-open", text: taskTitle(task), attrs: { type: "button", "data-action": "plan", "data-key": task.key } }));
  head.append(title);
  const meta = el(document, "p", { className: "wbs-task-meta" });
  meta.append(el(document, "span", { className: "wbs-count", text: `${taskProgress(task).text} steps done` }));
  if (lifecycleLabel(task)) meta.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
  appendTaskLinks(document, meta, task);
  head.append(meta, stageBar(document, task));
  const intent = textOf(task.intent);
  if (intent) head.append(el(document, "p", { className: "wbs-intent", text: intent }));
  box.append(head);
  const planToggle = el(document, "button", {
    className: "text-button wbs-plan-toggle",
    attrs: { type: "button", "data-action": "steps-plan", "data-key": task.key, "aria-expanded": String(plan) },
  });
  planToggle.append(el(document, "span", { text: plan ? "▾" : "▸", attrs: { "aria-hidden": "true" } }), el(document, "span", { text: "Plan" }));
  box.append(planToggle);
  if (plan) box.append(renderPlanSteps(document, task));
  const list = el(document, "ul", { className: "wbs-step-list" });
  for (const step of taskSteps(task)) {
    const item = el(document, "li");
    const row = el(document, "button", { className: "wbs-step-row", attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id } });
    row.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
    const minutes = stepMinutes(step);
    row.append(el(document, "span", { className: "wbs-count", text: minutes === null ? "" : formatMinutes(minutes) }));
    if (Array.isArray(step.flags) && step.flags.length) row.append(stepBadges(document, step));
    item.append(row);
    list.append(item);
  }
  box.append(list);
  return box;
}

// One Step: what it is, when it counts as done, why it is blocked, and what
// was recorded of it.
export function renderStepDetail(document, task, step, { now, back = "Steps", close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step" });
  box.append(panelTop(document, back, close));
  box.append(el(document, "p", { className: "wbs-step-task", text: taskTitle(task) }));
  const title = el(document, "h3", { className: "wbs-step-title" });
  title.append(stepMark(document, step), el(document, "span", { text: step.title ?? step.id }));
  box.append(title);
  const state = el(document, "p", { className: "wbs-step-state" });
  const minutes = stepMinutes(step);
  state.append(el(document, "span", { text: [stepStateLabel(step), minutes === null ? "" : formatMinutes(minutes)].filter(Boolean).join(" · ") }), stepBadges(document, step));
  box.append(state);
  const section = (heading, body, className = "") => {
    const part = el(document, "section", { className: `wbs-section ${className}`.trim() });
    part.append(el(document, "h4", { text: heading }));
    if (typeof body === "string") part.append(el(document, "p", { className: "wbs-text", text: body }));
    else part.append(body);
    box.append(part);
  };
  const blocker = blockerText(step.blocker);
  if (blocker) section("Blocked because", [blocker.kind, blocker.reason].filter(Boolean).join(": "), "is-danger");
  section("Details", typeof step.detail === "string" && step.detail ? step.detail : "No details recorded.");
  section("Done when", typeof step.verify === "string" && step.verify ? step.verify : "No check recorded.");
  const record = el(document, "dl", { className: "wbs-record" });
  const add = (name, value) => {
    if (value === null || value === undefined || value === "") return;
    record.append(el(document, "dt", { text: name }), el(document, "dd", { text: value }));
  };
  add("Step", step.id);
  add("Started", clockText(step.started_at, now));
  add("Finished", clockText(step.finished_at, now));
  add("Failed", clockText(step.failed_at, now));
  if (step.blocker?.since) add("Blocked since", clockText(step.blocker.since, now));
  add("Agent", typeof step.agent === "string" ? step.agent : "");
  if (Number.isFinite(step.attempts) && step.attempts > 0) add("Attempts", String(step.attempts));
  if (Array.isArray(step.depends_on) && step.depends_on.length) add("After", step.depends_on.join(", "));
  add("Note", typeof step.note === "string" ? step.note : "");
  section("Record", record);
  return box;
}

function panelTop(document, back, close) {
  const top = el(document, "div", { className: "wbs-step-top" });
  if (back) top.append(backButton(document, back));
  if (close) top.append(el(document, "button", { className: "text-button wbs-close", text: "Close", attrs: { type: "button", "data-action": "close" } }));
  return top;
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function countOf(value) {
  if (Array.isArray(value)) return value.length;
  return Number.isFinite(value) ? value : 0;
}

// A Story's plan: each of its Tasks with what it is for and how far it got.
export function renderStoryPlan(document, story, tasks, { back = null, close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step wbs-plan" });
  box.append(panelTop(document, back, close));
  box.append(el(document, "p", { className: "wbs-step-task", text: "Story plan" }));
  box.append(el(document, "h3", { className: "wbs-step-title", text: story ?? NO_STORY }));
  const done = tasks.filter((task) => { const { done: d, total } = taskProgress(task); return total > 0 && d === total; }).length;
  box.append(el(document, "p", { className: "wbs-step-state", text: `${done}/${tasks.length} tasks done` }));
  const list = el(document, "ul", { className: "wbs-plan-list" });
  for (const task of tasks) {
    const item = el(document, "li");
    const button = el(document, "button", { className: `wbs-plan-item tone-${taskTone(task)}`, attrs: { type: "button", "data-action": "plan", "data-key": task.key } });
    const top = el(document, "span", { className: "wbs-plan-item-top" });
    top.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }),
      el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
    const itemRefs = taskRefs(document, task, { links: false });
    if (itemRefs) top.append(itemRefs);
    if (lifecycleLabel(task)) top.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
    button.append(top);
    const intent = textOf(task.intent);
    if (intent) button.append(el(document, "span", { className: "wbs-intent", text: intent }));
    if (taskAttention(task).length) button.append(attentionBadges(document, task));
    item.append(button);
    list.append(item);
  }
  box.append(list);
  return box;
}

// Every Step of a Task in order, with what it does and when it counts as done.
export function renderPlanSteps(document, task) {
  const list = el(document, "ol", { className: "wbs-plan-steps" });
  for (const step of taskSteps(task)) {
    const item = el(document, "li", { className: `wbs-plan-step tone-${stepTone(step)}` });
    const open = el(document, "button", { className: "wbs-plan-step-open", attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id } });
    open.append(stepMark(document, step), el(document, "span", { className: "wbs-plan-step-id", text: step.id }),
      el(document, "span", { className: "wbs-name", text: step.title ?? step.id }),
      el(document, "span", { className: "wbs-count", text: stepStateLabel(step) }));
    item.append(open);
    const detail = textOf(step.detail);
    if (detail) item.append(el(document, "p", { className: "wbs-text", text: detail }));
    const verify = textOf(step.verify);
    if (verify) item.append(el(document, "p", { className: "wbs-text wbs-verify", text: `Done when: ${verify}` }));
    const facts = [];
    if (Array.isArray(step.depends_on) && step.depends_on.length) facts.push(`After ${step.depends_on.join(", ")}`);
    if (textOf(step.agent)) facts.push(`Agent ${textOf(step.agent)}`);
    if (facts.length) item.append(el(document, "p", { className: "wbs-muted wbs-plan-facts", text: facts.join(" · ") }));
    list.append(item);
  }
  return list;
}

// A Task's plan: its issue, what it is for, its revisions, and every Step.
export function renderTaskPlan(document, task, { back = null, close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step wbs-plan" });
  box.append(panelTop(document, back, close));
  box.append(el(document, "p", { className: "wbs-step-task", text: task.story ? `Task plan · ${task.story}` : "Task plan" }));
  box.append(el(document, "h3", { className: "wbs-step-title", text: taskTitle(task) }));
  const meta = el(document, "p", { className: "wbs-step-state" });
  meta.append(el(document, "span", { className: "wbs-count", text: `${taskProgress(task).text} steps done` }));
  if (lifecycleLabel(task)) meta.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
  appendTaskLinks(document, meta, task);
  box.append(meta);
  const section = (heading, body) => {
    const part = el(document, "section", { className: "wbs-section" });
    part.append(el(document, "h4", { text: heading }));
    part.append(typeof body === "string" ? el(document, "p", { className: "wbs-text", text: body }) : body);
    box.append(part);
  };
  section("Intent", textOf(task.intent) || "No intent recorded.");
  const revision = Number.isFinite(task.revision) ? `Revision ${task.revision}` : "";
  const pending = countOf(task.pending_revisions);
  const revisions = [revision, pending ? `${pending} pending revision${pending === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  if (revisions) section("Revisions", revisions);
  section("Steps", renderPlanSteps(document, task));
  return box;
}

// --- the view ---------------------------------------------------------------
// `fetchJson(path)` answers the payload or throws an error with `code` and
// `details` (api-client.js). `compact()` says whether the screen is a
// phone's. `onAvailability({ available, reason })` hears whether the pane
// has a WBS to show.
export function createWbsView({ paneId, document = globalThis.document, fetchJson, compact = () => false,
  onAvailability = () => {}, now = () => Date.now(), refreshMs = WBS_REFRESH_MS,
  timers = { setInterval: (...args) => globalThis.setInterval(...args), clearInterval: (id) => globalThis.clearInterval(id) } }) {
  const root = el(document, "div", { className: "wbs-pane", attrs: { "data-pane-id": paneId } });
  root.hidden = true;
  const toolbar = el(document, "div", { className: "wbs-toolbar" });
  const heading = el(document, "h2", { className: "wbs-heading", text: "WBS" });
  const modes = el(document, "div", { className: "settings-choices wbs-modes", attrs: { role: "group", "aria-label": "WBS view" } });
  const modeButtons = new Map();
  for (const [mode, label] of [["gantt", "Gantt"], ["table", "Table"]]) {
    const button = el(document, "button", { className: "settings-choice", text: label, attrs: { type: "button", "data-action": "mode", "data-mode": mode } });
    modeButtons.set(mode, button);
    modes.append(button);
  }
  // The gantt's time, as the TUI's + - ← → 0: zoom, move earlier or later, back to automatic.
  const zoomBox = el(document, "div", { className: "settings-choices wbs-zoom", attrs: { role: "group", "aria-label": "Gantt time" } });
  const zoomButton = (which, text, label) => el(document, "button", {
    className: "settings-choice wbs-zoom-button", text, attrs: { type: "button", "data-action": "time", "data-mode": which, "aria-label": label, title: label },
  });
  const zoomOut = zoomButton("out", "−", "Zoom out");
  const zoomText = el(document, "span", { className: "wbs-zoom-width", attrs: { "aria-live": "polite" } });
  const zoomIn = zoomButton("in", "+", "Zoom in");
  const earlier = zoomButton("earlier", "‹", "Earlier");
  const later = zoomButton("later", "›", "Later");
  const fit = zoomButton("auto", "Auto", "Automatic range");
  zoomBox.append(zoomOut, zoomText, zoomIn, earlier, later, fit);
  const status = el(document, "p", { className: "wbs-status", attrs: { role: "status" } });
  toolbar.append(heading, modes, zoomBox, status);
  const body = el(document, "div", { className: "wbs-body", attrs: { tabindex: "-1" } });
  const detail = el(document, "aside", { className: "wbs-side", attrs: { "aria-label": "Step" } });
  detail.hidden = true;
  const main = el(document, "div", { className: "wbs-main" });
  main.append(body, detail);
  root.append(toolbar, main);

  let tasks = null;
  let loaded = "";
  let error = null;
  let visible = false;
  let timer = null;
  let pending = null;
  let drawnAt = 0;
  let mode = "gantt";
  // What is open, newest last: a Story's plan, a Task's plan, a Task's Steps
  // (a phone's), one Step. A phone shows the last of `screens` (none: the
  // cards); a desktop shows the last of `side` beside the gantt or table.
  let screens = [];
  let side = [];
  // a phone's Steps screen with the Task's plan opened over its Steps
  let stepsPlan = false;
  // The gantt's zoom: { width, shift } once the user zoomed or moved, else null (automatic).
  let zoom = null;
  // The open Tasks of the gantt and the table: the user's choice, else open while in progress.
  const toggled = new Map();

  const findTask = (key) => tasks?.find((task) => task?.key === key) ?? null;
  const findStep = (task, id) => taskSteps(task).find((step) => step.id === id) ?? null;
  const findStory = (name) => storyGroups(tasks ?? []).find((group) => (group.story ?? "") === name) ?? null;

  function openKeys() {
    return new Set((tasks ?? []).filter((task) => toggled.get(task.key) ?? isActiveTask(task)).map((task) => task.key));
  }

  // An entry with what it points at, or null once the record lost it.
  function resolve(entry) {
    if (entry.kind === "story") {
      const group = findStory(entry.story);
      return group && { entry, group };
    }
    const task = findTask(entry.key);
    if (!task) return null;
    if (entry.kind !== "step") return { entry, task };
    const step = findStep(task, entry.step);
    return step && { entry, task, step };
  }

  // The entries up to the first one the record lost.
  function live(entries) {
    const kept = [];
    for (const entry of entries) {
      const found = resolve(entry);
      if (!found) break;
      kept.push(found);
    }
    return kept;
  }

  const BACK_TEXT = { story: "Story", plan: "Plan", task: "Steps", step: "Step" };
  const backText = (shown) => shown.length > 1 ? BACK_TEXT[shown.at(-2).entry.kind] : null;
  const SIDE_LABEL = { story: "Story plan", plan: "Task plan", step: "Step" };

  function renderEntry({ entry, group, task, step }, back, close, time) {
    if (entry.kind === "story") return renderStoryPlan(document, group.story, group.tasks, { back, close });
    if (entry.kind === "plan") return renderTaskPlan(document, task, { back, close });
    if (entry.kind === "task") return renderTaskSteps(document, task, { back: back ?? "Tasks", plan: stepsPlan });
    return renderStepDetail(document, task, step, { now: time, back, close });
  }

  // The element that had the focus, found again after a redraw by what it does.
  function focusKey() {
    const active = document.activeElement;
    if (!active || !root.contains?.(active) || !active.dataset?.action) return null;
    return [active.dataset.action, active.dataset.key ?? "", active.dataset.step ?? "", active.dataset.mode ?? "", active.dataset.story ?? ""];
  }

  function refocus(key) {
    if (!key) return;
    const [action, task, step, which, story] = key;
    const match = [...root.querySelectorAll("[data-action]")].find((node) => node.dataset.action === action &&
      (node.dataset.key ?? "") === task && (node.dataset.step ?? "") === step && (node.dataset.mode ?? "") === which &&
      (node.dataset.story ?? "") === story);
    match?.focus({ preventScroll: true });
  }

  function draw() {
    drawnAt = now();
    const phone = compact();
    root.setAttribute("data-layout", phone ? "compact" : "wide");
    modes.hidden = phone;
    for (const [name, button] of modeButtons) button.setAttribute("aria-pressed", String(name === mode));
    zoomBox.hidden = phone || mode !== "gantt" || !tasks?.length;
    if (!zoomBox.hidden) {
      const shown = viewRange(ganttRange(tasks, now()), zoom ?? {});
      const span = shown.end - shown.start;
      zoomText.textContent = widthLabel(span);
      zoomIn.disabled = nextWidth(span, "in") === null;
      zoomOut.disabled = nextWidth(span, "out") === null;
      fit.setAttribute("aria-pressed", String(zoom === null));
    }
    status.textContent = error ? error : tasks ? `Updated ${clockText(new Date(drawnAt).toISOString(), drawnAt)}` : "Loading WBS…";
    status.setAttribute("data-error", String(Boolean(error)));
    if (tasks === null) return;
    const keep = focusKey();
    const scroll = body.scrollTop;
    const time = now();
    let content;
    let panel = null;
    if (!tasks.length) {
      content = el(document, "p", { className: "wbs-empty", text: "No plans recorded yet." });
    } else if (phone) {
      const shown = live(screens);
      screens = shown.map(({ entry }) => entry);
      content = shown.length ? renderEntry(shown.at(-1), backText(shown) ?? "Tasks", false, time) : renderCards(document, tasks);
    } else {
      const shown = live(side);
      side = shown.map(({ entry }) => entry);
      const top = side.at(-1);
      const selected = top?.kind === "step" ? top : null;
      content = mode === "table" ? renderTable(document, tasks, { open: openKeys(), selected })
        : renderGantt(document, tasks, { now: time, open: openKeys(), selected, zoom });
      if (shown.length) {
        panel = renderEntry(shown.at(-1), backText(shown), true, time);
        detail.setAttribute("aria-label", SIDE_LABEL[top.kind]);
      }
    }
    body.replaceChildren(content);
    detail.hidden = panel === null;
    detail.replaceChildren(...(panel ? [panel] : []));
    body.scrollTop = scroll;
    refocus(keep);
  }

  // A phone moved to another screen: from its top, with the focus on it.
  function moved() {
    draw();
    body.scrollTop = 0;
    body.focus?.({ preventScroll: true });
  }

  // A desktop opened something: from the panel, on top of what it shows;
  // from the gantt or table, in its place (pressed again, it closes).
  function openBeside(entry, fromPanel) {
    const same = (other) => other && other.kind === entry.kind && other.key === entry.key && other.step === entry.step && other.story === entry.story;
    if (fromPanel) side = [...side, entry];
    else side = side.length === 1 && same(side[0]) ? [] : [entry];
    draw();
    if (fromPanel) detail.scrollTop = 0;
  }

  function open(entry, target) {
    if (compact()) {
      if (entry.kind === "task") stepsPlan = false;
      screens = [...screens, entry];
      moved();
    } else {
      openBeside(entry, Boolean(detail.contains?.(target)));
    }
  }

  // Zoom in or out, move earlier or later, or back to the automatic range.
  function moveTime(which) {
    if (!tasks?.length || mode !== "gantt" || compact()) return false;
    const auto = ganttRange(tasks, now());
    const shown = viewRange(auto, zoom ?? {});
    const span = shown.end - shown.start;
    if (which === "auto") zoom = null;
    else if (which === "in" || which === "out") {
      const width = nextWidth(span, which);
      if (width === null) return false;
      zoom = { width, shift: zoom?.shift ?? 0 };
    } else if (which === "earlier" || which === "later") {
      zoom = { width: zoom?.width ?? null, shift: (zoom?.shift ?? 0) + (which === "earlier" ? -1 : 1) };
    } else return false;
    draw();
    return true;
  }

  const TIME_KEYS = { "+": "in", "=": "in", "-": "out", "_": "out", ArrowLeft: "earlier", ArrowRight: "later", "0": "auto" };
  root.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const which = TIME_KEYS[event.key];
    if (!which || !body.contains?.(event.target)) return;
    // the arrows keep their own work in the side panel and on the table
    if (moveTime(which)) event.preventDefault?.();
  });

  // A swipe across the gantt moves its time (a touch screen wide enough for the gantt).
  let swipe = null;
  body.addEventListener("pointerdown", (event) => {
    swipe = event.pointerType === "touch" && event.target?.closest?.(".wbs-gantt") ? { x: event.clientX, y: event.clientY } : null;
  });
  body.addEventListener("pointerup", (event) => {
    if (!swipe) return;
    const dx = event.clientX - swipe.x;
    const dy = event.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > 2 * Math.abs(dy)) moveTime(dx > 0 ? "earlier" : "later");
  });
  body.addEventListener("pointercancel", () => { swipe = null; });

  root.addEventListener("click", (event) => {
    const target = event.target?.closest?.("[data-action]");
    if (!target || !root.contains?.(target)) return;
    const { action, key, step, mode: which, story } = target.dataset;
    if (action === "mode" && (which === "gantt" || which === "table")) { mode = which; draw(); }
    else if (action === "time") moveTime(which);
    else if (action === "toggle") { toggled.set(key, !openKeys().has(key)); draw(); }
    else if (action === "steps-plan") { stepsPlan = !stepsPlan; draw(); }
    else if (action === "story") open({ kind: "story", story: story ?? "" }, target);
    else if (action === "plan") open({ kind: "plan", key }, target);
    else if (action === "task") open({ kind: "task", key }, target);
    else if (action === "step") open({ kind: "step", key, step }, target);
    else if (action === "close") { side = []; draw(); }
    else if (action === "back" && compact()) { screens = screens.slice(0, -1); moved(); }
    else if (action === "back") { side = side.slice(0, -1); draw(); }
  });

  async function load() {
    try {
      const payload = await fetchJson(`/api/panes/${encodeURIComponent(paneId)}/wbs`);
      const next = Array.isArray(payload?.tasks) ? payload.tasks.filter((task) => task && typeof task === "object") : [];
      const text = JSON.stringify(next);
      const changed = text !== loaded || error !== null;
      tasks = next;
      loaded = text;
      error = null;
      onAvailability({ available: true });
      if (visible && (changed || now() - drawnAt >= REDRAW_MS)) draw();
    } catch (failure) {
      const reason = failure?.details?.reason ?? (failure?.code === "wbs_unavailable" ? "not_wbs" : null);
      if (reason === "not_wbs" || reason === "wbs_missing" || tasks === null) {
        onAvailability({ available: false, reason: reason ?? "wbs_failed" });
        return;
      }
      // what was shown stays, with what went wrong
      error = "Couldn't update the WBS. Trying again shortly.";
      if (visible) draw();
    }
  }

  function refresh() {
    if (pending) return pending;
    pending = load().finally(() => { pending = null; });
    return pending;
  }

  return {
    kind: "wbs",
    paneId,
    root,
    show() {
      visible = true;
      root.hidden = false;
      draw();
      void refresh();
      if (timer === null) {
        timer = timers.setInterval(() => {
          if (document.visibilityState === "hidden") return;
          void refresh();
        }, refreshMs);
      }
    },
    hide() {
      visible = false;
      root.hidden = true;
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
    },
    get visible() { return visible; },
    // the chat lens's `check` asks once to learn whether the pane has a WBS
    refresh() { return refresh(); },
    // what a chat has that a WBS has not
    setAgent() {},
    setStatus() {},
    sent() { return null; },
    unsent() {},
    pend() { return null; },
    answered() {},
    agentText: "",
    waitingPlan: false,
    // the screen changed between a phone's and a desktop's
    relayout() { if (visible) draw(); },
    destroy() {
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      root.remove();
    },
  };
}
