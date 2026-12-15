// The Chat lens: an agent pane's conversation (Claude Code's, Codex's,
// OpenCode's, Kiro CLI's, Antigravity's or Pi's) drawn as turns, beside the pane's
// terminal in the same place. Switching lenses only shows one and hides
// the other: the terminal stays attached, and the chat keeps what it read.
//
// Adapted from herdr-web-ui (MIT, Copyright (c) 2026 devswha),
// https://github.com/devswha/herdr-web-ui -- src/components/ChatView.tsx and
// ChatView.css, rewritten as plain DOM code without React.
import { COPY_ICONS, renderMarkdown } from "./markdown.js?v=1.4.75";
import { highlightCodeBlocks } from "./code-highlight.js?v=1.4.75";
import { copyMenu } from "./copy-menu.js?v=1.4.75";
import { lineDiff } from "./diff.js?v=1.4.75";
import {
  deliveredFiles,
  formatWorkDuration,
  commandText,
  isCommandTool,
  isLiveWorkTurn,
  isQuestionTool,
  isTodoTool,
  isToolNarration,
  parseToolInput,
  planOf,
  questionAnswers,
  splitDeliveredPath,
  turnSections,
  todoCallSummary,
  todoItems,
  toolVerb,
  workFailed,
  workSummary,
  workTitle,
} from "./work-blocks.js?v=1.4.75";
import { paneRenames } from "../pane-rename.js?v=1.4.75";
import { ConversationLoader } from "./conversation-refresh.js?v=1.4.75";
import { OPTIMISTIC_MS, PENDING_CLOCK_ICON, answerRecord, foldsUserMessage, pendingMessage, pendingShowsClock, settleAnswers, settlePending, showsWorking, workingSince as turnBegan, workingText } from "./chat-activity.js?v=1.4.75";
import {
  chatMayBecomeAvailable,
  chatReadBusy,
  chatUnavailableText,
  chooseLens,
  readOpenPanesIn,
  readPaneLens,
  writePaneLens,
} from "../lens-preference.js?v=1.4.75";

// Scrolling this close to the top reads the page before it.
const LOAD_OLDER_PX = 400;
// This close to the end counts as at the end: new turns keep it there.
const FOLLOW_BOTTOM_PX = 48;
// Panes whose chat is kept while another is shown.
const KEPT_CHATS = 4;
// What the Chat button is called for each kind of view it shows.
const LENS_NAMES = Object.freeze({ chat: "Chat", wbs: "WBS", htop: "htop" });
// What its title says it shows.
const LENS_TITLES = Object.freeze({ chat: "Show the conversation", wbs: "Show the WBS", htop: "Show htop" });
// Answers kept per pane for If-None-Match.
const KEPT_ANSWERS = 16;
// While the chat is shown, a read now and then in case a change was missed.
const BACKSTOP_MS = 15_000;
// A pane whose chat may appear later (no session yet) is asked again after this.
const RECHECK_MS = 10_000;
// The agent turns whose text the prompt card looks for its context in.
const AGENT_TEXT_TURNS = 2;

function element(document, tag, { className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value);
  return node;
}

function formatTime(ts) {
  if (typeof ts !== "string") return null;
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const COPIED_MS = 1_500;

function formatCount(count) {
  return Number(count).toLocaleString("en-US");
}

// Copies text, over the clipboard API where the page is secure and by the
// older copy command elsewhere. Answers whether it worked.
export async function copyText(text, document = globalThis.document) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  const scratch = document.createElement("textarea");
  scratch.value = text;
  scratch.setAttribute("readonly", "");
  scratch.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
  document.body.append(scratch);
  scratch.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  scratch.remove();
  return ok;
}

// The turn a work block belongs to: a turn split by a plan keys its later
// blocks `<turn key>~<section>`.
const turnKeyOf = (blockKey) => blockKey.replace(/~\d+$/u, "");

// A stable name for each turn across reads: its role and time, and which of
// the turns with that same role and time it is.
export function turnKeys(turns) {
  const seen = new Map();
  return turns.map((turn) => {
    const base = `${turn.role}|${turn.ts ?? ""}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return `${base}|${count}`;
  });
}

// ---------------------------------------------------------------------------
// One pane's chat.

function createPaneChat({ paneId, document, fetchJson, isLinkablePath, onOpenPath, onViewInTerminal, onCopy, onAvailability, onDrawn = () => {}, images = null }) {
  const root = element(document, "div", { className: "chat-pane", attrs: { "data-pane-id": paneId } });
  root.hidden = true;
  const scroller = element(document, "div", { className: "chat-scroll", attrs: { role: "log", "aria-live": "polite", "aria-label": "Conversation", tabindex: "0" } });
  const transcript = element(document, "div", { className: "chat-transcript" });
  const olderButton = element(document, "button", { className: "secondary-button chat-older", text: "Earlier messages", attrs: { type: "button", "data-action": "older" } });
  const beginning = element(document, "p", { className: "chat-endcap", text: "Beginning of conversation" });
  const turnsHost = element(document, "div", { className: "chat-turns" });
  // The message just sent, until the transcript has it, and the working row.
  const activity = element(document, "div", { className: "chat-activity" });
  const stateLine = element(document, "p", { className: "chat-state", attrs: { role: "status" } });
  const retryButton = element(document, "button", { className: "secondary-button chat-retry", text: "Try again", attrs: { type: "button", "data-action": "retry" } });
  const jumpButton = element(document, "button", { className: "chat-jump", text: "Jump to latest", attrs: { type: "button", "data-action": "jump" } });
  olderButton.hidden = true;
  beginning.hidden = true;
  retryButton.hidden = true;
  jumpButton.hidden = true;
  transcript.append(olderButton, beginning, turnsHost, activity, stateLine, retryButton);
  scroller.append(transcript);
  root.append(scroller, jumpButton);

  // Answers by query, for If-None-Match: an unchanged page is not sent again.
  const answers = new Map();
  async function fetchPage(query) {
    const params = new URLSearchParams();
    if (query.before) params.set("before", query.before);
    if (query.since) params.set("since", query.since);
    const key = params.toString();
    const known = answers.get(key);
    const path = `/api/panes/${encodeURIComponent(paneId)}/conversation${key ? `?${key}` : ""}`;
    const result = await fetchJson(path, { etag: known?.etag });
    if (result.notModified && known) return known.answer;
    if (result.notModified) return fetchJson(path, {}).then((fresh) => remember(key, fresh));
    return remember(key, result);
  }
  function remember(key, result) {
    answers.delete(key);
    if (result.etag) answers.set(key, { etag: result.etag, answer: result.payload });
    while (answers.size > KEPT_ANSWERS) answers.delete(answers.keys().next().value);
    return result.payload;
  }

  let status = null;
  // The agent the pane runs, for the working row's words.
  let agent = "claude";
  // When the agent began working, as this page saw it (the row counts from the
  // prompt that began the turn when the transcript says), when the page last
  // saw it stop, and how long a send alone keeps the working row up before
  // any status answers it.
  let workingSince = null;
  let idleAt = null;
  let optimisticUntil = 0;
  let pending = [];
  // answers given on the prompt card, shown until the transcript moves on
  let cardAnswers = [];
  // the last texts this page sent to the pane (a Stop puts one back in the box)
  let recentSent = [];
  const noteSent = (message) => { recentSent = [...recentSent, message.text].slice(-5); };
  // The turns shown when a send whose text shows later went out.
  let turnsAtSend = null;
  let ticker = null;
  let activityKey = null;
  let visible = false;
  let stick = true;
  let savedScrollTop = 0;
  let olderState = "idle";
  let error = null;
  let backstop = null;
  let rendered = { revision: -1, status: null };
  // Turn elements by key, with what they were drawn from.
  const drawn = new Map();
  // What the reader opened or closed: work blocks by turn, rows by turn and part.
  const blockChoice = new Map();
  const openRows = new Set();
  // Long user messages the reader opened, by turn.
  const openMessages = new Set();
  // Answered plans opened whole, by `<turn key>#<part index>`.
  const openPlans = new Set();
  // Whole tool outputs fetched on request, by tool id.
  const wholeOutputs = new Map();

  const loader = new ConversationLoader({
    fetchPage,
    onRead: () => {
      onAvailability({ available: true });
      // an unchanged answer after a failed read: the failure is over
      if (error) { error = null; render({}); }
    },
    onChange: (history, { older }) => {
      error = null;
      render({ older });
    },
    onError: (failure, { older }) => {
      const reason = failure?.code === "conversation_unavailable" ? failure.details?.reason ?? null : null;
      // busy this time: the chat keeps what it shows and says so (the backstop reads again)
      const busy = chatReadBusy(reason);
      if (failure?.code === "conversation_unavailable" && !busy) {
        onAvailability({ available: false, reason });
        return;
      }
      if (older) olderState = "failed";
      else error = busy ? { message: chatUnavailableText(reason) } : failure;
      render({});
    },
  });

  // --- drawing --------------------------------------------------------------

  const markdown = (text, className = "markdown") => {
    const node = element(document, "div", { className });
    node.innerHTML = renderMarkdown(text, { isLinkablePath });
    highlightCodeBlocks(node);
    // local `![](path)` images: chat-images.js
    images?.attach(node, paneId);
    return node;
  };

  function fileLine(path, suffix = "") {
    const line = element(document, "p", { className: "chat-tool-file" });
    if (isLinkablePath(path)) {
      const button = element(document, "button", { className: "md-file", text: path, attrs: { type: "button", "data-path": path, title: `Open ${path}` } });
      line.append(button);
    } else {
      line.append(document.createTextNode(path));
    }
    if (suffix) line.append(document.createTextNode(suffix));
    return line;
  }

  function diffView(before, after) {
    const pre = element(document, "pre", { className: "chat-diff" });
    for (const line of lineDiff(before, after)) {
      const span = element(document, "span", {
        className: line.kind === "add" ? "chat-diff-add" : line.kind === "del" ? "chat-diff-del" : "",
        text: `${line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}${line.text}\n`,
      });
      pre.append(span);
    }
    return pre;
  }

  function todoList(items) {
    const list = element(document, "ul", { className: "chat-todos" });
    const words = { completed: "done", in_progress: "in progress", pending: "to do", cancelled: "cancelled" };
    for (const item of items) {
      const row = element(document, "li", { className: `chat-todo is-${item.status}` });
      row.append(element(document, "span", { className: "chat-todo-mark", attrs: { "aria-hidden": "true" } }));
      row.append(element(document, "span", { text: item.label }));
      row.append(element(document, "span", { className: "sr-only", text: ` (${words[item.status]})` }));
      list.append(row);
    }
    return list;
  }

  function questionList(questions, answers = []) {
    const list = element(document, "div", { className: "chat-questions" });
    for (const question of questions) {
      if (question === null || typeof question !== "object" || typeof question.question !== "string") continue;
      list.append(element(document, "p", { className: "chat-question", text: question.question }));
      const options = Array.isArray(question.options) ? question.options.filter((option) => typeof option?.label === "string") : [];
      if (options.length > 0) {
        const choices = element(document, "ul", { className: "chat-question-options" });
        for (const option of options) {
          const row = element(document, "li", { text: option.label });
          if (typeof option.description === "string" && option.description) {
            row.append(element(document, "span", { className: "chat-tool-meta", text: ` — ${option.description}` }));
          }
          choices.append(row);
        }
        list.append(choices);
      }
      const answer = answers[questions.indexOf(question)];
      if (typeof answer === "string") {
        const line = element(document, "p", { className: "chat-question-answer" });
        line.append(element(document, "span", { className: "chat-tool-meta", text: "Answered: " }), document.createTextNode(answer));
        list.append(line);
      }
    }
    return list.childElementCount > 0 ? list : null;
  }

  function toolInput(part) {
    const io = element(document, "div", { className: "chat-tool-io" });
    const raw = () => element(document, "pre", { text: part.input ?? "" });
    if (part.input_truncated) {
      io.append(raw(), element(document, "p", { className: "chat-tool-meta", text: "The input is cut short here." }));
      return io;
    }
    if (isTodoTool(part.name)) {
      const items = todoItems(part.input);
      if (items !== null && items.length > 0) { io.append(todoList(items)); return io; }
    }
    const input = parseToolInput(part.input ?? "");
    if (input === null) { io.append(raw()); return io; }
    // a question (Claude's AskUserQuestion, OpenCode's question): what it asked
    // and the choices it gave; Claude's answers are read out of the result
    if (isQuestionTool(part.name) && Array.isArray(input.questions)) {
      const answers = part.name === "AskUserQuestion" ? questionAnswers(input.questions, part.output) : [];
      const shown = questionList(input.questions, answers);
      if (shown !== null) { io.append(shown); return io; }
    }
    const text = (key) => (typeof input[key] === "string" ? input[key] : undefined);
    const path = text("file_path") ?? text("notebook_path") ?? text("path");
    // Claude's Bash and Codex's exec_command (`cmd`) or shell (an argv)
    const command = text("command") ?? text("cmd") ?? commandText(input.command);
    if (command !== undefined) {
      io.append(element(document, "pre", { text: command }));
      if (text("description")) io.append(element(document, "p", { className: "chat-tool-meta", text: text("description") }));
    } else if (text("old_string") !== undefined || text("new_string") !== undefined) {
      if (path) io.append(fileLine(path));
      io.append(diffView(text("old_string") ?? "", text("new_string") ?? ""));
    } else if (Array.isArray(input.edits) && input.edits.every((edit) => edit !== null && typeof edit === "object")) {
      if (path) io.append(fileLine(path));
      for (const edit of input.edits) {
        io.append(diffView(typeof edit.old_string === "string" ? edit.old_string : "", typeof edit.new_string === "string" ? edit.new_string : ""));
      }
    } else if (text("content") !== undefined) {
      if (path) io.append(fileLine(path));
      io.append(element(document, "pre", { text: text("content") }));
    } else if (part.name === "REPL" && text("code") !== undefined) {
      // a Code Mode script: its code as written, not as JSON
      io.append(element(document, "pre", { text: text("code") }));
    } else if (path) {
      io.append(fileLine(path, text("pattern") ? ` (${text("pattern")})` : ""));
    } else {
      io.append(raw());
    }
    return io;
  }

  function toolOutput(part) {
    const whole = part.id ? wholeOutputs.get(part.id) : undefined;
    const output = whole?.text ?? part.output ?? "";
    if (!output && !part.output_truncated) return null;
    const section = element(document, "section", { className: "chat-tool-output" });
    section.append(element(document, "h5", { text: part.error ? "Error" : "Output" }));
    section.append(element(document, "pre", { className: "chat-tool-io", text: output }));
    if (part.output_truncated && part.id && whole?.text === undefined) {
      const label = whole?.state === "loading" ? "Loading the whole output…"
        : whole?.state === "failed" ? "Couldn't load the whole output. Try again"
          : `Show the whole output (${formatCount(part.output_size ?? 0)} characters)`;
      const button = element(document, "button", { className: "secondary-button chat-tool-more", text: label,
        attrs: { type: "button", "data-action": "whole-output", "data-tool-id": part.id } });
      button.disabled = whole?.state === "loading";
      section.append(button);
    }
    return section;
  }

  // Claude's answers, each shown under its question, are its result whole
  function answeredInPlace(part) {
    if (part.name !== "AskUserQuestion" || part.output_truncated || part.error) return false;
    const questions = parseToolInput(part.input ?? "")?.questions;
    return Array.isArray(questions) && questions.length > 0 &&
      questionAnswers(questions, part.output).every((answer) => answer !== null);
  }

  function rowDetail(part) {
    const detail = element(document, "div", { className: "work-row-detail" });
    const head = element(document, "div", { className: "work-row-tools" });
    head.append(element(document, "span", { className: "work-row-tool", text: part.name }));
    if (isCommandTool(part.name)) {
      head.append(element(document, "button", { className: "chat-link-button", text: "View in terminal",
        attrs: { type: "button", "data-action": "view-terminal" } }));
    }
    detail.append(head, toolInput(part));
    const output = answeredInPlace(part) ? null : toolOutput(part);
    if (output) detail.append(output);
    return detail;
  }

  function caret() {
    return element(document, "span", { className: "work-caret", attrs: { "aria-hidden": "true" } });
  }

  function toolRow(part, rowKey) {
    const open = openRows.has(rowKey);
    const row = element(document, "div", { className: `work-row${part.error ? " is-error" : ""}`, attrs: { "data-row": rowKey } });
    const summary = todoCallSummary(part) ?? part.summary ?? "";
    const verb = toolVerb(part);
    const narration = verb === null && isToolNarration(part);
    const head = element(document, "button", { className: "work-row-head", attrs: { type: "button", "aria-expanded": String(open), "data-action": "toggle-row" } });
    // a verb or the agent's sentence stands in for the tool's name, which the title keeps
    if (verb || narration) head.title = `${part.name} · ${summary}`;
    head.append(caret());
    if (!narration) head.append(element(document, "span", { className: `work-row-name${verb ? " is-verb" : ""}`, text: verb ?? part.name }));
    if (summary && summary !== part.name) {
      if (!narration) head.append(document.createTextNode(" "));
      head.append(element(document, "span", { className: "work-row-summary", text: summary }));
    }
    if (part.error) head.append(document.createTextNode(" "), element(document, "span", { className: "work-row-failed", text: "failed" }));
    row.append(head);
    if (open) row.append(rowDetail(part));
    return row;
  }

  function thinkingRow(part, rowKey) {
    const open = openRows.has(rowKey);
    const row = element(document, "div", { className: "work-row work-row-thinking", attrs: { "data-row": rowKey } });
    const head = element(document, "button", { className: "work-row-head", attrs: { type: "button", "aria-expanded": String(open), "data-action": "toggle-row" } });
    head.append(caret(), element(document, "span", { className: "work-row-name", text: "Thinking" }));
    row.append(head);
    if (open) row.append(element(document, "div", { className: "work-row-detail work-thinking", text: part.text }));
    return row;
  }

  // `whole`: the block holds all the turn's work, so the turn's span is its time
  function workBlock(turn, key, parts, live, whole = true) {
    const chosen = blockChoice.get(key);
    // open by default, a settled turn too; the header folds it
    const open = chosen ?? true;
    const block = element(document, "section", { className: `work-block${live ? " is-live" : ""}${live && status === "blocked" ? " is-waiting" : ""}`, attrs: { "data-block": key } });
    const head = element(document, "button", { className: "work-block-head", attrs: { type: "button", "aria-expanded": String(open), "data-action": "toggle-block" } });
    head.append(caret(), element(document, "span", { className: "work-block-title",
      text: workTitle({ live, status, duration: whole ? formatWorkDuration(turn.ts, turn.end_ts ?? null) : null }) }));
    const summary = workSummary(parts);
    if (summary) head.append(element(document, "span", { className: "work-block-summary", text: `· ${summary}` }));
    const failed = workFailed(parts);
    if (failed > 0) head.append(element(document, "span", { className: "work-block-failed", text: `· ${failed} failed` }));
    block.append(head);
    if (open) {
      const rows = element(document, "div", { className: "work-block-rows" });
      parts.forEach((part) => {
        const index = turn.parts.indexOf(part);
        const rowKey = `${key}#${index}`;
        if (part.kind === "thinking") rows.append(thinkingRow(part, rowKey));
        else if (part.kind === "text") rows.append(markdown(part.text, `markdown work-narration${part.failed ? " chat-text-failed" : ""}`));
        else if (part.kind === "tool") rows.append(toolRow(part, rowKey));
      });
      block.append(rows);
    }
    return block;
  }

  // Files the agent handed over (SendUserFile): its caption, then a line per
  // file that opens it as a path in the text does -- the viewer, or the Files
  // tab on the pane's own machine.
  function fileCard(part) {
    const { files, caption } = deliveredFiles(part);
    const card = element(document, "section", { className: "chat-files" });
    card.append(element(document, "p", { className: "chat-files-head", text: files.length === 1 ? "Sent you a file" : `Sent you ${files.length} files` }));
    if (caption) card.append(markdown(caption, "markdown chat-files-caption"));
    const list = element(document, "ul", { className: "chat-files-list" });
    for (const path of files) {
      const { name, folder } = splitDeliveredPath(path);
      const item = element(document, "li");
      const line = isLinkablePath(path)
        ? element(document, "button", { className: "chat-file", attrs: { type: "button", "data-path": path, title: `Open ${path}` } })
        : element(document, "span", { className: "chat-file is-plain", attrs: { title: path } });
      line.append(element(document, "span", { className: "chat-file-name", text: name }));
      if (folder) line.append(element(document, "span", { className: "chat-file-folder", text: folder }));
      item.append(line);
      list.append(item);
    }
    card.append(list);
    return card;
  }

  // A plan Claude put to the user (ExitPlanMode), in the open as Markdown: what
  // became of it, its file, and what the user wrote back when they said no.
  const PLAN_STATE = { approved: "Approved", rejected: "Not approved", waiting: "Waiting for your answer" };
  // A plan already answered is read again less often: a long one folds to its
  // first lines, open on request. One waiting for an answer is shown whole.
  function planCard(part, key) {
    const { plan, truncated, path, state, feedback } = planOf(part);
    const folds = state !== "waiting" && foldsUserMessage(plan);
    const open = folds && openPlans.has(key);
    const card = element(document, "section", { className: `chat-plan${state ? ` is-${state}` : ""}${folds ? " is-capped" : ""}${open ? " is-expanded" : ""}`,
      attrs: { "data-plan": key } });
    const head = element(document, "div", { className: "chat-plan-head" });
    head.append(element(document, "span", { className: "chat-plan-title", text: "Plan" }));
    if (state) head.append(element(document, "span", { className: "chat-plan-state", text: PLAN_STATE[state] }));
    head.append(copyButton(plan, "Copy plan"));
    card.append(head);
    if (path) card.append(fileLine(path));
    card.append(markdown(plan, "markdown chat-plan-body"));
    if (folds) {
      card.append(element(document, "button", { className: "chat-bubble-more chat-plan-more", text: open ? "Show less" : "Show the whole plan",
        attrs: { type: "button", "data-action": "unfold-plan", "aria-expanded": String(open) } }));
    }
    if (truncated) card.append(element(document, "p", { className: "chat-tool-meta", text: "The plan is cut short here." }));
    if (feedback) {
      const said = element(document, "div", { className: "chat-plan-feedback" });
      said.append(element(document, "p", { className: "chat-tool-meta", text: "You said" }), markdown(feedback));
      card.append(said);
    }
    return card;
  }

  function copyButton(text, label) {
    const button = element(document, "button", { className: "chat-copy", attrs: { type: "button", "data-action": "copy-text", "aria-label": label, title: label } });
    button.innerHTML = COPY_ICONS;
    button.dataset.copy = text;
    return button;
  }

  // --- the end of the chat: the message on its way, and the working row ---

  function drawActivity() {
    const now = Date.now();
    pending = settlePending(pending, loader.history.turns, now);
    cardAnswers = settleAnswers(cardAnswers, loader.history.turns, now);
    const working = showsWorking({ status, optimisticUntil, now });
    if (working && workingSince === null) workingSince = now;
    if (!working && status !== "working") workingSince = null;
    const since = turnBegan({ turns: loader.history.turns, seen: workingSince, now, idleAt, sending: pending.length > 0 });
    const text = working ? workingText(since, now, agent) : "";
    const key = `${pending.map((item) => `${item.at}:${pendingShowsClock(item, now)}:${item.text}`).join("\n")}|${cardAnswers.map((item) => `${item.at}:${item.text}`).join("\n")}|${text}`;
    if (key !== activityKey) {
      activityKey = key;
      const nodes = pending.map((item) => {
        const article = element(document, "article", { className: "chat-turn chat-turn-user is-pending", attrs: { "aria-label": "Sending" } });
        const bubble = element(document, "div", { className: "chat-bubble" });
        bubble.append(element(document, "p", { className: "chat-pending-text", text: item.text }));
        const meta = element(document, "div", { className: "chat-turn-meta", text: "Sending…" });
        // a message the transcript has not had for a while gets a clock
        if (pendingShowsClock(item, now)) meta.insertAdjacentHTML("afterbegin", PENDING_CLOCK_ICON);
        article.append(bubble, meta);
        return article;
      });
      // an answer given on the prompt card, until the agent's next step shows
      for (const item of cardAnswers) {
        const line = element(document, "p", { className: "chat-answered", attrs: { role: "status" } });
        line.append(element(document, "span", { className: "chat-answered-label", text: "You answered" }),
          element(document, "span", { className: "chat-answered-text", text: item.text }));
        nodes.push(line);
      }
      if (working) {
        const row = element(document, "p", { className: "chat-working", attrs: { role: "status" } });
        row.append(element(document, "span", { className: "chat-working-dots", attrs: { "aria-hidden": "true" } }),
          element(document, "span", { text }));
        nodes.push(row);
      }
      activity.replaceChildren(...nodes);
    }
    // the time ticks while the row shows; a pending bubble is dropped on time
    const ticking = visible && (working || pending.length > 0 || cardAnswers.length > 0);
    if (ticking && ticker === null) ticker = setInterval(() => { drawActivity(); keepAtEnd(); }, 1_000);
    if (!ticking && ticker !== null) { clearInterval(ticker); ticker = null; }
  }

  function keepAtEnd() {
    if (visible && stick) scroller.scrollTop = scroller.scrollHeight;
  }

  function timeElement(ts) {
    const time = formatTime(ts);
    if (time === null) return null;
    return element(document, "time", { text: time, attrs: { datetime: ts } });
  }

  function folded(className, label, ts, body) {
    const details = element(document, "details", { className });
    const summary = element(document, "summary");
    summary.append(element(document, "span", { text: label }));
    const time = timeElement(ts);
    if (time) summary.append(document.createTextNode(" · "), time);
    details.append(summary, body);
    return details;
  }

  function turnElement(turn, key, live) {
    const compact = turn.parts.find((part) => part.kind === "compact");
    if (compact) return folded("chat-compact", "Conversation compacted", turn.ts, markdown(compact.text, "markdown chat-compact-text"));
    const notice = turn.parts.find((part) => part.kind === "notice");
    // a stop (Esc) is one quiet line, nothing to open
    if (notice?.source === "stopped") {
      const line = element(document, "p", { className: "chat-compact chat-stopped" });
      line.append(element(document, "span", { text: "Stopped" }));
      const time = timeElement(turn.ts);
      if (time) line.append(document.createTextNode(" · "), time);
      return line;
    }
    if (notice) {
      const first = notice.text.split("\n").find((line) => line.trim())?.trim() ?? "Notice";
      return folded("chat-compact chat-notice", first.length > 96 ? `${first.slice(0, 95)}…` : first, turn.ts,
        element(document, "pre", { className: "chat-compact-text", text: notice.text }));
    }
    if (turn.role === "user") {
      const article = element(document, "article", { className: "chat-turn chat-turn-user" });
      const text = turn.parts.filter((part) => part.kind === "text").map((part) => part.text).join("\n\n");
      const images = turn.parts.filter((part) => part.kind === "image").length;
      const bubble = element(document, "div", { className: "chat-bubble" });
      if (images > 0) bubble.append(element(document, "p", { className: "chat-image-note", text: images === 1 ? "Pasted image" : `${images} pasted images` }));
      if (text) bubble.append(markdown(text));
      // bash mode (`!`): the command the person ran and what it printed
      for (const shell of turn.parts.filter((part) => part.kind === "shell")) {
        bubble.append(element(document, "pre", { className: "chat-shell-command", text: `! ${shell.command}` }));
        const printed = [shell.stdout, shell.stderr].filter((stream) => typeof stream === "string" && stream.length > 0).join("\n");
        if (printed) bubble.append(element(document, "pre", { className: "chat-shell-output", text: printed }));
      }
      // a long message folds to its first lines (chat-activity.js)
      if (foldsUserMessage(text)) {
        const open = openMessages.has(key);
        bubble.classList.add("is-capped");
        bubble.classList.toggle("is-expanded", open);
        bubble.append(element(document, "button", { className: "chat-bubble-more", text: open ? "Show less" : "Show all",
          attrs: { type: "button", "data-action": "unfold-message", "aria-expanded": String(open) } }));
      }
      const meta = element(document, "div", { className: "chat-turn-meta" });
      const time = timeElement(turn.ts);
      if (time) meta.append(time);
      if (text) meta.append(copyButton(text, "Copy message"));
      article.append(bubble, meta);
      return article;
    }
    const article = element(document, "article", { className: "chat-turn chat-turn-agent" });
    const sections = turnSections(turn.parts);
    // the work running now is the last section's that has any
    const liveAt = sections.findLastIndex((section) => section.work.length > 0);
    sections.forEach(({ work, answer: said }, index) => {
      if (work.length > 0) {
        article.append(workBlock(turn, index === 0 ? key : `${key}~${index}`, work, live && index === liveAt, sections.length === 1));
      }
      for (const part of said) {
        article.append(part.kind === "text" ? markdown(part.text, part.failed ? "markdown chat-text-failed" : "markdown") : planOf(part) !== null ? planCard(part, `${key}#${turn.parts.indexOf(part)}`) : fileCard(part));
      }
    });
    const answer = sections.at(-1)?.answer ?? [];
    const answerText = answer.filter((part) => part.kind === "text").map((part) => part.text).join("\n\n");
    if (answerText) {
      const meta = element(document, "div", { className: "chat-turn-meta" });
      meta.append(copyMenu(document, answerText));
      const time = timeElement(turn.end_ts ?? turn.ts);
      if (time) meta.append(time);
      article.append(meta);
    }
    return article;
  }

  function atBottom() {
    return scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - FOLLOW_BOTTOM_PX;
  }

  function scrollToBottom() {
    scroller.scrollTop = scroller.scrollHeight;
    stick = true;
    jumpButton.hidden = true;
  }

  function render({ older = false, force = false } = {}) {
    const history = loader.history;
    const anchor = older && !stick ? { top: scroller.scrollTop, height: scroller.scrollHeight } : null;
    const turns = history.turns;
    const keys = turnKeys(turns);
    const changed = force || rendered.revision !== history.revision || rendered.status !== status;
    if (changed) {
      let created = false;
      const nodes = turns.map((turn, index) => {
        const key = keys[index];
        const live = isLiveWorkTurn(turn, index === turns.length - 1, status);
        // the live turn's header follows the agent's status; others only their own turn
        const signature = `${live ? `live:${status}` : ""}|${JSON.stringify(turn)}`;
        const known = drawn.get(key);
        if (!force && known && known.signature === signature) return known.node;
        const node = turnElement(turn, key, live);
        drawn.set(key, { signature, node, turn, live });
        created = true;
        return node;
      });
      const kept = new Set(keys);
      for (const key of drawn.keys()) if (!kept.has(key)) drawn.delete(key);
      // moved into place one by one: turns already on the page stay where they are
      let cursor = turnsHost.firstChild;
      for (const node of nodes) {
        if (node === cursor) { cursor = cursor.nextSibling; continue; }
        turnsHost.insertBefore(node, cursor);
      }
      while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
      rendered = { revision: history.revision, status };
      if (created && !stick && !older && history.loaded && turns.length > 0) {
        jumpButton.textContent = "New messages";
        jumpButton.hidden = false;
      }
    }
    olderButton.hidden = typeof history.olderCursor !== "string";
    olderButton.disabled = olderState === "loading";
    olderButton.textContent = olderState === "loading" ? "Loading earlier messages…"
      : olderState === "failed" ? "Couldn't load earlier messages. Try again" : "Earlier messages";
    beginning.hidden = !(history.loaded && history.olderCursor === null && turns.length > 0);
    const message = error ? `Couldn't load the conversation: ${error.message || "unknown error"}`
      : !history.loaded ? "Loading conversation…"
        : turns.length === 0 ? "No conversation yet. Send a message below." : "";
    stateLine.textContent = message;
    stateLine.hidden = !message;
    stateLine.classList.toggle("is-error", Boolean(error));
    retryButton.hidden = !error;
    drawActivity();
    // the find bar marks the turns again when they changed (chat-find.js)
    onDrawn({ turns: changed });
    if (!visible) return;
    if (anchor) scroller.scrollTop = anchor.top + (scroller.scrollHeight - anchor.height);
    else if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  function redrawTurn(key) {
    const known = drawn.get(key);
    if (!known) return;
    const node = turnElement(known.turn, key, known.live);
    known.node.replaceWith(node);
    known.node = node;
    onDrawn({ turns: true });
  }

  async function loadWholeOutput(toolId) {
    const turnKey = [...drawn.entries()].find(([, value]) => value.turn.parts.some((part) => part.kind === "tool" && part.id === toolId))?.[0];
    wholeOutputs.set(toolId, { state: "loading" });
    if (turnKey) redrawTurn(turnKey);
    try {
      const result = await fetchJson(`/api/panes/${encodeURIComponent(paneId)}/conversation/tools/${encodeURIComponent(toolId)}`, {});
      wholeOutputs.set(toolId, { state: "done", text: String(result.payload?.output ?? "") });
    } catch {
      wholeOutputs.set(toolId, { state: "failed" });
    }
    if (turnKey) redrawTurn(turnKey);
  }

  async function loadOlder() {
    if (olderState === "loading" || typeof loader.history.olderCursor !== "string") return;
    olderState = "loading";
    render({});
    await loader.loadOlder();
    if (olderState === "loading") olderState = "idle";
    render({});
  }

  // --- events ---------------------------------------------------------------

  // Only the reader scrolling up lets go of the end. The view getting shorter
  // under the reader (the prompt card, the keyboard, a taller composer) is no
  // scroll of theirs: a scroll event that lands after it, before the end is
  // caught up with, must not stop the following.
  let lastTop = 0;
  scroller.addEventListener("scroll", () => {
    if (!visible) return;
    const top = scroller.scrollTop;
    if (atBottom()) stick = true;
    else if (top < lastTop - 1) stick = false;
    lastTop = top;
    if (stick && !atBottom()) scroller.scrollTop = scroller.scrollHeight;
    if (stick) jumpButton.hidden = true;
    else if (jumpButton.hidden) {
      jumpButton.textContent = "Jump to latest";
      jumpButton.hidden = false;
    }
    if (scroller.scrollTop < LOAD_OLDER_PX && olderState === "idle") void loadOlder();
  }, { passive: true });

  // A resized composer or a raised keyboard shrinks the view without a scroll:
  // a reader at the end stays there. So do the turns growing under it: a turn
  // off screen stands in at a guessed height (content-visibility in
  // chat-view.css) until it nears the view, and takes its own when it does.
  const resizes = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { if (visible && stick) scroller.scrollTop = scroller.scrollHeight; })
    : null;
  resizes?.observe(scroller);
  resizes?.observe(turnsHost);

  // A copy that worked shows a check on its button for a moment; one that
  // failed says why in the page's feedback line.
  function copied(button, ok) {
    if (!ok) { onCopy(false); return; }
    button.classList.add("is-copied");
    clearTimeout(button.copiedTimer);
    button.copiedTimer = setTimeout(() => button.classList.remove("is-copied"), COPIED_MS);
  }

  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const path = target?.closest("[data-path]");
    if (path && root.contains(path)) {
      event.preventDefault();
      // The paths written before this one in the same turn, and the folder
      // the agent works in: where a relative one most likely points.
      const turn = path.closest(".chat-turn");
      const before = turn ? [...turn.querySelectorAll("[data-path]")] : [];
      const earlier = before.slice(0, Math.max(0, before.indexOf(path))).map((node) => node.dataset.path);
      onOpenPath(path.dataset.path, { near: earlier, cwd: loader.history.metadata?.cwd ?? null });
      return;
    }
    const action = target?.closest("[data-action]");
    if (!action || !root.contains(action)) return;
    switch (action.dataset.action) {
      case "older": void loadOlder(); break;
      case "retry": error = null; render({}); loader.refresh({ now: true }); break;
      case "jump": scrollToBottom(); break;
      case "view-terminal": onViewInTerminal(); break;
      case "copy-text": void copyText(action.dataset.copy ?? "", document).then((ok) => copied(action, ok)); break;
      case "copy-choice": {
        const menu = action.closest(".chat-copy-menu");
        if (menu) menu.open = false;
        void copyText(action.dataset.copy ?? "", document).then((ok) => copied(menu?.querySelector(".chat-copy") ?? action, ok));
        break;
      }
      case "copy-code": {
        const code = action.closest(".md-code")?.querySelector("pre")?.textContent ?? "";
        void copyText(code, document).then((ok) => copied(action, ok));
        break;
      }
      case "unfold-code": {
        const block = action.closest(".md-code");
        const expanded = block.classList.toggle("is-expanded");
        action.setAttribute("aria-expanded", String(expanded));
        action.textContent = expanded ? "Show less" : `Show all ${action.dataset.lines} lines`;
        break;
      }
      case "unfold-plan": {
        const card = action.closest(".chat-plan");
        const open = card.classList.toggle("is-expanded");
        if (open) openPlans.add(card.dataset.plan); else openPlans.delete(card.dataset.plan);
        action.setAttribute("aria-expanded", String(open));
        action.textContent = open ? "Show less" : "Show the whole plan";
        if (!open && card.getBoundingClientRect().top < scroller.getBoundingClientRect().top) card.scrollIntoView({ block: "start" });
        break;
      }
      case "unfold-message": {
        const bubble = action.closest(".chat-bubble");
        const key = [...drawn.entries()].find(([, value]) => value.node.contains(action))?.[0];
        const open = bubble.classList.toggle("is-expanded");
        if (key) { if (open) openMessages.add(key); else openMessages.delete(key); }
        action.setAttribute("aria-expanded", String(open));
        action.textContent = open ? "Show less" : "Show all";
        // folded from its end, the message's top comes back into view
        if (!open && bubble.getBoundingClientRect().top < scroller.getBoundingClientRect().top) bubble.scrollIntoView({ block: "start" });
        break;
      }
      case "toggle-block": {
        const key = action.closest("[data-block]")?.dataset.block;
        if (!key) break;
        blockChoice.set(key, action.getAttribute("aria-expanded") !== "true");
        redrawTurn(turnKeyOf(key));
        break;
      }
      case "toggle-row": {
        const key = action.closest("[data-row]")?.dataset.row;
        if (!key) break;
        if (openRows.has(key)) openRows.delete(key); else openRows.add(key);
        // reading inside the block is a choice to keep it open when the turn settles
        const blockKey = key.slice(0, key.lastIndexOf("#"));
        if (!blockChoice.has(blockKey)) blockChoice.set(blockKey, true);
        redrawTurn(turnKeyOf(blockKey));
        break;
      }
      case "whole-output": void loadWholeOutput(action.dataset.toolId); break;
      default: break;
    }
  });

  return {
    paneId,
    root,
    loader,
    // What find in the conversation searches (chat-find.js): the drawn turns,
    // the view they scroll in, and the pages before them not read yet.
    findRoot: turnsHost,
    scroller,
    older: () => ({ more: typeof loader.history.olderCursor === "string", state: olderState }),
    loadOlder: () => loadOlder(),
    // Reads the newest page (on first use, on a change, on a send).
    refresh({ now = false } = {}) { loader.refresh({ now }); },
    // Back to the end, and following it (a message was just sent).
    follow() {
      stick = true;
      jumpButton.hidden = true;
      if (visible) scroller.scrollTop = scroller.scrollHeight;
    },
    // A message the composer just sent: shown at the end as on its way, with
    // the working row, until the transcript has it.
    // Returns the pending message it shows, or null, so a failed send takes
    // back only its own.
    sent(text) {
      const now = Date.now();
      const message = typeof text === "string" && text.trim() ? pendingMessage(text, loader.history.turns, now, pending.length, recentSent) : null;
      if (message) { pending = [...pending, message]; noteSent(message); }
      // the transcript as the send went out: pend() places its message after it
      turnsAtSend = message ? null : loader.history.turns;
      optimisticUntil = now + OPTIMISTIC_MS;
      if (status !== "working") workingSince = now;
      drawActivity();
      stick = true;
      jumpButton.hidden = true;
      keepAtEnd();
      return message;
    },
    // The message answered a password prompt: it never shows, though the
    // pane still works on it.
    // The message sent, once known to be no password answer: shown on its way
    // until the transcript has it.
    pend(text) {
      if (typeof text !== "string" || !text.trim()) return null;
      const message = pendingMessage(text, turnsAtSend ?? loader.history.turns, Date.now(), pending.length, recentSent);
      turnsAtSend = null;
      pending = [...pending, message];
      noteSent(message);
      drawActivity();
      if (stick) keepAtEnd();
      return message;
    },
    // An answer went out from the prompt card: said in the chat until the
    // transcript moves on.
    answered(text) {
      const record = answerRecord(text, loader.history.turns);
      if (!record) return;
      cardAnswers = [...cardAnswers, record];
      drawActivity();
      if (stick) keepAtEnd();
    },
    // The send failed: nothing is on its way.
    unsent(message) {
      pending = pending.filter((item) => item !== message);
      optimisticUntil = 0;
      drawActivity();
    },
    setAgent(next) {
      if (!next || next === agent) return;
      agent = next;
      activityKey = null;
      drawActivity();
    },
    setStatus(next) {
      if (next === status) return;
      // a status that answers the send ends the guess
      if (next !== null) optimisticUntil = 0;
      if (next === "working" && status !== "working" && workingSince === null) workingSince = Date.now();
      if (next !== null && next !== "working" && next !== "blocked") idleAt = Date.now();
      status = next;
      if (loader.history.loaded) render({});
      else { drawActivity(); keepAtEnd(); }
    },
    show() {
      if (visible) return;
      visible = true;
      root.hidden = false;
      render({});
      if (stick) scroller.scrollTop = scroller.scrollHeight;
      else scroller.scrollTop = savedScrollTop;
      clearInterval(backstop);
      backstop = setInterval(() => loader.refresh(), BACKSTOP_MS);
      // what it kept while hidden may be another conversation's by now (the
      // agent restarted, or another page watching it took the change)
      loader.refresh({ now: true });
      drawActivity();
      keepAtEnd();
    },
    hide() {
      if (!visible) return;
      savedScrollTop = scroller.scrollTop;
      visible = false;
      root.hidden = true;
      clearInterval(backstop);
      backstop = null;
      clearInterval(ticker);
      ticker = null;
    },
    get visible() { return visible; },
    // The text of the last agent turns loaded (the prompt card asks whether
    // its context is in it yet: prompt-card.js contextVisible).
    get agentText() {
      return loader.history.turns.filter((turn) => turn.role !== "user").slice(-AGENT_TEXT_TURNS)
        .flatMap((turn) => turn.parts.filter((part) => part.kind === "text").map((part) => part.text)).join("\n\n");
    },
    // Whether the last turn holds a plan still waiting for an answer, drawn
    // whole (the prompt card then leaves it out: prompt-card.js planInChat).
    get waitingPlan() {
      const last = loader.history.turns.at(-1);
      return last?.role === "assistant" && last.parts.some((part) => planOf(part)?.state === "waiting");
    },
    get scrollTop() { return scroller.scrollTop; },
    destroy() {
      clearInterval(backstop);
      clearInterval(ticker);
      loader.stop();
      resizes?.disconnect();
      root.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// The lens switch for the selected pane, and each cell's lens in a split.

// The panes whose conversation is watched now are `current`; `wanted` the ones
// on screen in Chat. Answers what to ask for and what to let go.
export function watchChanges(current, wanted) {
  const next = new Set(wanted);
  return { add: [...next].filter((id) => !current.has(id)), remove: [...current].filter((id) => !next.has(id)) };
}

// Which kept chats go, oldest first (`order` as a Map keeps them), so at most
// `keep` stay. A chat on screen or of a cell on screen (`kept`) never goes,
// however many cells there are.
export function chatsToDrop(order, { keep, kept }) {
  let extra = order.length - keep;
  const drop = [];
  for (const id of order) {
    if (extra <= 0) break;
    if (kept.has(id)) continue;
    drop.push(id);
    extra -= 1;
  }
  return drop;
}

// `connection` is the page's terminal socket (watchConversation /
// unwatchConversation / onConversation). `fetchJson(path, { etag })` answers
// { payload, etag } or { notModified: true }, and throws errors with status,
// code and details. `layout()` answers { compact, touch }.
// In a split, setCells() hands in the cells on screen: each shows its own
// pane's chat in its own host when its lens is Chat, and `lens` is the
// focused cell's (the selected pane's). `onCellsChange()` asks for the cells
// to be drawn again (a pane's chat became available or not, a lens chosen),
// which hands them in again; `onCells(cells, paneId)` hears the cells after
// each change (null without a split).
// `views` are what a pane that is no agent's shows in this lens instead of a
// conversation, by the name the page gives it: { wbs: ({ paneId, document,
// onAvailability, onViewInTerminal }) => view } (public/wbs/wbs-view.js,
// public/htop/htop-view.js). A view has a chat's face (root, show, hide,
// refresh, destroy, visible) and `kind`, its name; the Chat button then says
// that name ("WBS", "htop").
export function createChatLens({ document = globalThis.document, stage, host, chatButton, terminalButton, group,
  storage, layout, connection, fetchJson, isLinkablePath = () => false, onOpenPath = () => {}, onCopy = () => {},
  onLensChange = () => {}, onChatDrawn = () => {}, onCellsChange = () => {}, onCells = () => {}, images = null, views = {} }) {
  const chats = new Map();
  // paneId -> { state: "checking" | "available" | "unavailable", reason, checkedAt }
  const availability = new Map();
  let paneId = null;
  // the agent whose conversation each pane has ("claude", "codex"), when the
  // chat reads that agent; the selected pane's is `agentName`
  const agents = new Map();
  let agentName = null;
  let lens = "terminal";
  // The conversations watched now.
  const watched = new Set();
  // The split's cells on screen, by pane: { lens, roomy, host, agent, status },
  // or null without a split. `gridPanes` are the panes a split asked about
  // (cellState): their chats are kept while it shows.
  let cells = null;
  const gridPanes = new Set();
  // The lens and pane last told to onLensChange.
  // `kind`: what the lens shows ("chat", "wbs", "htop"), null over the terminal.
  let reported = { lens: "terminal", paneId: null, kind: null };
  // Lenses chosen on this page, ahead of storage (which may refuse to keep them).
  const chosen = new Map();
  const shortcut = /Mac|iPhone|iPad/u.test(globalThis.navigator?.platform ?? "") ? "Cmd+J" : "Ctrl+J";

  // What the pane shows in this lens: "chat" (its conversation) or the name
  // of one of `views` ("wbs", "htop").
  const kindOf = (id) => (Object.hasOwn(views, agentOf(id) ?? "") ? agentOf(id) : "chat");

  function chatFor(id) {
    let chat = chats.get(id);
    // the pane's program changed (wbs or htop ended, an agent started): what it
    // showed goes, and the new one is read afresh
    if (chat && (chat.kind ?? "chat") !== kindOf(id)) {
      chat.hide();
      chat.destroy();
      chats.delete(id);
      availability.delete(id);
      chat = null;
    }
    if (chat) {
      chats.delete(id);
      chats.set(id, chat);
      return chat;
    }
    const onAvailability = ({ available, reason = null }) => {
      const before = availability.get(id);
      availability.set(id, available ? { state: "available", reason: null, checkedAt: Date.now() }
        : { state: "unavailable", reason, checkedAt: Date.now() });
      if (before?.state === availability.get(id).state && before?.reason === reason) return;
      // a cell's Chat button follows: the split is drawn again
      if (cells !== null && gridPanes.has(id)) onCellsChange();
      else apply();
    };
    const kind = kindOf(id);
    const onViewInTerminal = () => setLensFor(id, "terminal");
    chat = kind !== "chat" ? views[kind]({ paneId: id, document, onAvailability, onViewInTerminal }) : createPaneChat({
      paneId: id, document, fetchJson, isLinkablePath, onOpenPath, onCopy, images,
      onViewInTerminal,
      onDrawn: (drawn) => onChatDrawn(chat, drawn),
      onAvailability,
    });
    host.append(chat.root);
    chats.set(id, chat);
    const kept = new Set([paneId, ...gridPanes, ...(cells?.keys() ?? [])]);
    for (const oldest of chatsToDrop([...chats.keys()], { keep: KEPT_CHATS, kept })) {
      chats.get(oldest).destroy();
      chats.delete(oldest);
      // read afresh if it is shown again
      availability.delete(oldest);
    }
    return chat;
  }

  function chatAvailable(id) {
    const known = availability.get(id);
    return known?.state === "available" || known?.state === "checking";
  }

  const agentOf = (id) => (id === paneId ? agentName : agents.get(id) ?? null);
  const hasChat = (id) => id !== null && agentOf(id) !== null && chatAvailable(id);

  // What the Chat button of pane `id` says.
  function chatTitle(id, available) {
    if (!available) return chatUnavailableText(unavailableReason(id));
    return `${LENS_TITLES[kindOf(id)] ?? LENS_TITLES.chat} (${shortcut})`;
  }

  function unavailableReason(id) {
    if (!agentOf(id)) return "not_supported_agent";
    return availability.get(id)?.reason ?? null;
  }

  // Reads a pane's conversation once to learn whether it has a chat, and again
  // after a while when the reason may pass (no session yet).
  function check(id, agent) {
    const chat = chatFor(id);
    const known = availability.get(id);
    const stale = known?.state === "unavailable" && chatMayBecomeAvailable(known.reason) && Date.now() - known.checkedAt > RECHECK_MS;
    chat.setAgent(agent);
    if (!known || stale) {
      if (!known) availability.set(id, { state: "checking", reason: null, checkedAt: Date.now() });
      else known.checkedAt = Date.now();
      chat.refresh({ now: true });
    }
    return chat;
  }

  function watchOnly(ids) {
    const { add, remove } = watchChanges(watched, ids);
    for (const id of remove) { watched.delete(id); connection.unwatchConversation(id); }
    for (const id of add) { watched.add(id); connection.watchConversation(id); }
  }

  // A chat taken to another place is hidden first, while its place can still
  // be read: it keeps its scroll, and show() puts it back.
  function place(chat, parent, { first = false } = {}) {
    if (chat.root.parentElement === parent) return;
    chat.hide();
    if (first) parent.prepend(chat.root);
    else parent.append(chat.root);
  }

  // The lens one pane would open in on its own (the choice kept for it, else
  // "Open panes in").
  function wantedLens(id, available) {
    const { compact, touch } = layout();
    return chooseLens({
      stored: chosen.get(id) ?? readPaneLens(storage, id), chatAvailable: available,
      preference: readOpenPanesIn(storage), compact, touch,
    });
  }

  function apply() {
    const available = hasChat(paneId);
    const next = paneId === null ? "terminal"
      : cells !== null ? cells.get(paneId)?.lens ?? "terminal"
        : wantedLens(paneId, available);
    const shownKind = paneId === null || next !== "chat" ? null : kindOf(paneId);
    const changed = next !== reported.lens || paneId !== reported.paneId || shownKind !== reported.kind;
    lens = next;
    const shown = cells !== null
      ? [...cells].filter(([, cell]) => cell.lens === "chat").map(([id]) => id)
      : lens === "chat" && paneId !== null ? [paneId] : [];
    // hidden first, while its place is still read: a hidden chat keeps its scroll
    for (const [id, chat] of chats) {
      if (shown.includes(id)) continue;
      chat.hide();
      // back in the stage, out of a cell that may be gone
      place(chat, host);
    }
    stage.dataset.lens = lens;
    if (cells !== null) {
      for (const id of shown) {
        const cell = cells.get(id);
        const chat = chatFor(id);
        place(chat, cell.host, { first: true });
        if (cell.agent) chat.setAgent(cell.agent);
        chat.setStatus(cell.status ?? null);
        chat.show();
      }
    } else if (lens === "chat") {
      const chat = chats.get(paneId);
      if (chat) { place(chat, host); chat.show(); }
    }
    chatButton.setAttribute("aria-pressed", String(lens === "chat"));
    terminalButton.setAttribute("aria-pressed", String(lens === "terminal"));
    chatButton.setAttribute("aria-disabled", String(!available));
    chatButton.title = chatTitle(paneId, available);
    // a WBS or htop pane's button says so, in words and icon
    const kind = paneId === null ? "chat" : kindOf(paneId);
    if (chatButton.dataset.view !== kind) {
      chatButton.dataset.view = kind;
      const word = chatButton.querySelector?.(".lens-label");
      if (word) word.textContent = LENS_NAMES[kind] ?? LENS_NAMES.chat;
    }
    terminalButton.title = `Show the terminal (${shortcut})`;
    group.hidden = paneId === null;
    watchOnly(shown);
    onCells(cells === null ? null : [...cells].map(([id, cell]) => ({ paneId: id, ...cell })), paneId);
    if (changed) {
      const previous = reported;
      reported = { lens, paneId, kind: shownKind };
      onLensChange(lens, paneId, previous, shownKind);
    }
  }

  // Keeps `next` as the lens of `id`. In a split, the cells are drawn again
  // with it (which hands them in again); a chat the pane does not have, or one
  // its cell has no room for, is not chosen.
  function setLensFor(id, next) {
    if (id === null) return;
    if (next === "chat" && !hasChat(id)) return;
    const cell = cells?.get(id);
    if (next === "chat" && cell && cell.roomy === false) return;
    chosen.set(id, next);
    writePaneLens(storage, id, next);
    if (cell) onCellsChange();
    else apply();
  }
  const setLens = (next) => setLensFor(paneId, next);

  chatButton.addEventListener("click", () => {
    if (chatButton.getAttribute("aria-disabled") === "true") return;
    setLens("chat");
  });
  terminalButton.addEventListener("click", () => setLens("terminal"));

  connection.onConversation((message) => {
    const chat = chats.get(message.pane_id);
    if (!chat) return;
    // Changed, or the server cannot watch it (too many watched, or no monitor):
    // read it now either way; a conversation that is gone answers 404 and the
    // pane falls back to its terminal.
    chat.refresh();
  });
  // A new socket watches nothing: each chat on screen reads what changed meanwhile.
  connection.onReconnect(() => { for (const id of watched) chats.get(id)?.refresh(); });

  return {
    // A pane carried to another project has a new id: its lens choice follows.
    // A chat is bound to the id it reads by, so the old one is let go and the
    // new id reads its conversation afresh when it is shown.
    renamePanes(moves) {
      for (const [from, to] of paneRenames(moves)) {
        if (chosen.has(from)) { chosen.set(to, chosen.get(from)); chosen.delete(from); }
        const old = chats.get(from);
        if (old) { old.destroy(); chats.delete(from); }
        availability.delete(from);
        if (agents.has(from)) { agents.set(to, agents.get(from)); agents.delete(from); }
        if (gridPanes.delete(from)) gridPanes.add(to);
        if (watched.has(from)) { connection.unwatchConversation(from); watched.delete(from); }
        if (reported.paneId === from) reported = { ...reported, paneId: to };
        if (paneId === from) paneId = to;
      }
    },
    // The pane shown now, the agent the snapshot names for it when the chat
    // reads that agent ("claude", "codex"; `claude: true` is "claude"), and its status.
    select(nextPaneId, { agent = null, claude = false, status = null } = {}) {
      paneId = nextPaneId ?? null;
      agentName = typeof agent === "string" && agent ? agent : claude ? "claude" : null;
      if (paneId !== null) agents.set(paneId, agentName);
      if (paneId !== null && agentName !== null) check(paneId, agentName).setStatus(status);
      apply();
    },
    // What a split's cell of `id` shows, for its agent (the snapshot's, when
    // the chat reads it, else null): the lens the pane would open in alone,
    // whether it has a chat, and what its Chat button says.
    cellState(id, agent = null) {
      agents.set(id, typeof agent === "string" && agent ? agent : null);
      if (id === paneId) agentName = agents.get(id);
      gridPanes.add(id);
      if (agents.get(id)) check(id, agents.get(id));
      const available = hasChat(id);
      return {
        lens: wantedLens(id, available),
        chatAvailable: available,
        chatTitle: chatTitle(id, available),
        view: kindOf(id),
      };
    },
    // The split's cells on screen ([{ paneId, lens, roomy, host, agent, status }]),
    // or null when no split is: each Chat cell shows its pane's chat in its host.
    setCells(list) {
      cells = list ? new Map(list.map(({ paneId: id, ...cell }) => [id, cell])) : null;
      if (cells === null) gridPanes.clear();
      apply();
    },
    setStatus(id, status) { chats.get(id)?.setStatus(status); },
    // "Open panes in" changed: a pane never chosen for follows it now.
    reapply() { if (cells !== null) onCellsChange(); else apply(); },
    toggle() { setLens(lens === "chat" ? "terminal" : "chat"); },
    showTerminal() { setLens("terminal"); },
    // Switches to the Chat lens; false when this pane has none.
    showChat() {
      if (!hasChat(paneId)) return false;
      setLens("chat");
      return lens === "chat";
    },
    // A cell's Chat or Terminal button.
    setCellLens(id, next) { setLensFor(id, next); },
    get chatAvailable() { return hasChat(paneId); },
    // A message went out from the composer: the chat shows it on its way and
    // goes to the end, following what comes, wherever the reader had scrolled.
    sent(id, text) {
      const chat = chats.get(id);
      if (!chat?.visible) return null;
      const message = chat.sent(text);
      chat.refresh({ now: true });
      return message;
    },
    unsent(id, message) { chats.get(id)?.unsent(message); },
    pend(id, text) { const chat = chats.get(id); return chat?.visible ? chat.pend(text) : null; },
    answered(id, text) { chats.get(id)?.answered(text); },
    get lens() { return lens; },
    get paneId() { return paneId; },
    chatFor: (id) => chats.get(id) ?? null,
  };
}
