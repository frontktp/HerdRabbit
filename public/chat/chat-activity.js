// What the end of the Chat lens says while the agent works: a "<agent> is
// working" row with the time it has taken, and the message just sent shown
// as a pending bubble until the transcript has it. Also the rule for when a
// long user message folds.

import { agentLabelFor, agentNamesWith } from "../agents.js?v=1.4.65";

// How long a sent message waits for the transcript before its bubble goes
// (a minute, as Ovis's src/lib/sentWaiting.ts, MIT):
// the turn has not come by then (Esc in the terminal, an agent that rewrote
// it, a turn with no time), and the chat stops saying it is on its way.
export const PENDING_MS = 60_000;
// How long a pending bubble waits before it gets a clock. An idle agent
// writes the turn within a second and a slow PC within a few, so a clock
// sooner would flash on most sends; past this something holds it (a turn
// still running, a PC far away). Ovis's WAITING_SEND_MS and WAITING_HINT_MS
// (src/lib/sentWaiting.ts, MIT).
export const PENDING_CLOCK_MS = 5_000;
// How long a send alone (no status yet) keeps the working row up.
export const OPTIMISTIC_MS = 30_000;

// Whether the working row shows: the agent works, or a message just went out
// and no status has answered it yet. A blocked agent shows its card instead.
export function showsWorking({ status, optimisticUntil = 0, now = Date.now() }) {
  if (status === "blocked") return false;
  if (status === "working") return true;
  return optimisticUntil > now;
}

// "12s", "1m 12s", "1h 3m".
export function formatElapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// The name a row or card gives the agent herdr names.
export function agentLabel(agent) {
  return agentLabelFor(agent);
}

export function workingText(since, now = Date.now(), agent = "claude") {
  const working = `${agentLabel(agent)} is working`;
  return since === null || since === undefined ? working : `${working} · ${formatElapsed(now - since)}`;
}

// When the agent's turn began, as its own screen counts it: the prompt that
// began it, the last user turn with words or images that is no message sent
// while it worked (`queued`) and no notice. `seen` (when this page saw it
// start working, or sent a message) stands in when the transcript cannot say:
// no such prompt, no time on it, a message from here not in it yet
// (`sending`), or a prompt older than an idle the page saw (`idleAt`). A prompt
// timed ahead of this device's clock counts from now. Time the turn waited on
// the agent's question (`pausedMs`, Kiro's tool approvals) is left out, as
// the agent's own clock leaves it out.
export function workingSince({ turns = [], seen = null, now = Date.now(), idleAt = null, sending = false }) {
  if (sending) return seen;
  const prompt = (turns ?? []).findLast((turn) => turn?.role === "user" && !turn.queued
    && (turn.parts ?? []).some((part) => part.kind === "text" || part.kind === "image"));
  const at = typeof prompt?.ts === "string" ? Date.parse(prompt.ts) : Number.NaN;
  if (!Number.isFinite(at)) return seen;
  if (idleAt !== null && at < idleAt) return seen;
  // the time the turn waited on a question the agent asked does not count
  const paused = Number.isFinite(prompt.pausedMs) && prompt.pausedMs > 0 ? prompt.pausedMs : 0;
  return Math.min(at + paused, now);
}

// A user turn's text as the composer would have sent it, for matching.
export function comparableText(text) {
  return String(text ?? "").replace(/\s+/gu, " ").trim();
}

export function userTexts(turns) {
  return userEntries(turns).map((entry) => entry.text);
}

// The user turns that say something, each with a mark that finds it again in
// a later read of the transcript (its time and words).
function userEntries(turns) {
  return (turns ?? []).filter((turn) => turn?.role === "user").flatMap((turn) => {
    const raw = (turn.parts ?? []).filter((part) => part.kind === "text").map((part) => part.text).join("\n\n");
    const text = comparableText(raw);
    return text ? [{ text, mark: `${turn.ts ?? ""}\u0000${text}` }] : [];
  });
}

// Whether a user turn is the message sent: the same words, or the same words
// at its end. After a Stop, Claude Code puts the stopped message back in its
// input box and the next one is typed after it, so Claude gets both as one,
// with no space between. So an ending counts only when what comes before it
// is a message this page sent earlier (priors); "do not deploy" is not
// "deploy", whoever sent it. Anything else waits for the stale rule.
export function saysSent(said, sent, priors = []) {
  const wanted = comparableText(sent);
  if (wanted === "") return false;
  if (said === wanted) return true;
  if (!said.endsWith(wanted)) return false;
  const before = said.slice(0, -wanted.length);
  return priors.some((prior) => comparableText(prior) === before.trim());
}

// How long a pending message waits on a newer user turn that is not it before
// it goes: the transcript said something else where it should have been.
export const STALE_PENDING_MS = 5_000;

// A pending message as sent: its text, when, the last user turn the
// transcript had then (its turn comes after that one), how many messages were
// still on their way before it (their turns come first), and how many user
// turns already said it (for a transcript where that last turn is gone).
export function pendingMessage(text, turns, now = Date.now(), ahead = 0, priors = []) {
  const entries = userEntries(turns);
  const after = entries.at(-1)?.mark ?? null;
  return {
    text, at: now, ahead, after, priors: priors.map(comparableText),
    // which turn with that mark it is (one without a time can repeat)
    afterNth: entries.filter((entry) => entry.mark === after).length,
    baseline: entries.filter((entry) => saysSent(entry.text, text, priors)).length,
  };
}

// The user turns that came after a pending message was sent, or null when the
// turn it was sent after is no longer in the transcript read.
function turnsAfter(item, entries) {
  if (item.after === null || item.after === undefined) return entries;
  let seen = 0;
  const index = entries.findIndex((entry) => entry.mark === item.after && (seen += 1) === item.afterNth);
  return index < 0 ? null : entries.slice(index + 1);
}

// The pending messages still waiting. One goes once a user turn after it
// says it (or ends in it), once newer user turns than the ones before it have
// come for STALE_PENDING_MS and none said it, or after PENDING_MS at most.
export function settlePending(pending, turns, now = Date.now(), maxAge = PENDING_MS) {
  const entries = userEntries(turns);
  return pending.filter((item) => {
    if (now - item.at > maxAge) return false;
    const after = turnsAfter(item, entries);
    if (after === null) return entries.filter((entry) => saysSent(entry.text, item.text, item.priors)).length <= (item.baseline ?? 0);
    if (after.some((entry) => saysSent(entry.text, item.text, item.priors))) return false;
    return !(now - item.at >= STALE_PENDING_MS && after.length > (item.ahead ?? 0));
  });
}

// Whether a pending bubble has waited long enough to show its clock.
export function pendingShowsClock(item, now = Date.now()) {
  return Number.isFinite(item?.at) && now - item.at >= PENDING_CLOCK_MS;
}

// The clock a pending bubble shows once it has waited: a fixed icon, never
// built from what was sent.
export const PENDING_CLOCK_ICON = '<svg class="chat-pending-clock" viewBox="0 0 16 16" aria-hidden="true" focusable="false">'
  + '<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75V8l2.25 1.5"/></svg>';

// A long user message (a pasted log, a whole file) folds to USER_FOLD_LINES
// lines behind "Show all", so the exchange around it stays in view: a message
// of more lines than that, or of more characters than about that many lines
// hold in the widest bubble (a paste with few breaks). A link counts as its
// words, not its address. Adapted from Ovis's shouldFoldUserMessage
// (src/lib/userMessageFold.ts, MIT), itself from t3code's
// shouldCollapseUserMessage (MIT).
export const USER_FOLD_LINES = 12;
export const USER_FOLD_CHARS = 900;
const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\((?:<[^>\n]*>|[^\s)]*)\)/gu;

export function foldsUserMessage(text) {
  const shown = String(text ?? "").replace(/\r\n?/gu, "\n").replace(MARKDOWN_LINK, "$1").trim();
  if (shown === "") return false;
  return shown.length > USER_FOLD_CHARS || shown.split("\n").length > USER_FOLD_LINES;
}

// How long the chat shows an answer given on a prompt card while the
// transcript has nothing newer to show for it.
export const ANSWER_MS = 60_000;

// What the transcript looked like: its turns and its last turn's parts.
function transcriptMark(turns) {
  return `${turns.length}:${turns.at(-1)?.parts?.length ?? 0}`;
}

// An answer given on a prompt card: its words, when, and the transcript then.
export function answerRecord(text, turns, now = Date.now()) {
  const said = String(text ?? "").trim();
  return said ? { text: said, at: now, mark: transcriptMark(turns) } : null;
}

// The answers still worth showing: until the transcript moves on (the agent's
// next step stands for it then), or ANSWER_MS at most.
export function settleAnswers(answers, turns, now = Date.now()) {
  const mark = transcriptMark(turns);
  return answers.filter((item) => now - item.at <= ANSWER_MS && item.mark === mark);
}

// The agents whose chat offers Stop: Esc interrupts them (OpenCode's takes
// two, see stopPresses).
const STOP_AGENTS = Object.freeze(agentNamesWith("stop"));

// What Stop sends to the agent: how many Escs, and the pause between them.
// OpenCode (1.18.34, packages/tui/src/component/prompt/index.tsx) interrupts
// only on a second Esc within 5 seconds of the first ("esc again to
// interrupt"), so its Stop sends both. They go apart, not as one write:
// two Escs back to back can read as Alt+Esc.
export const OPENCODE_STOP_GAP_MS = 400;
export function stopPresses(agent) {
  return String(agent ?? "").toLowerCase() === "opencode"
    ? { presses: 2, gapMs: OPENCODE_STOP_GAP_MS }
    : { presses: 1, gapMs: 0 };
}

// OpenCode's Esc is not always its interrupt: an open autocomplete list, its
// shell mode ("!") or an input without the focus takes it first, and the two
// Escs then stop nothing. So a moment after an OpenCode Stop the chat looks
// again, and says so if the agent still works. A hint, not a retry: another
// Esc could close what the first one opened.
export const OPENCODE_STOP_CHECK_MS = 2_500;
export const OPENCODE_STOP_HINT = "OpenCode is still working. If it should stop, press Stop again or press Esc twice in the terminal.";
export function stopFollowUp(agent) {
  return String(agent ?? "").toLowerCase() === "opencode"
    ? { afterMs: OPENCODE_STOP_CHECK_MS, message: OPENCODE_STOP_HINT }
    : null;
}

// Whether the composer shows Stop: the Chat lens is on the pane of an agent
// with Stop (public/agents.js) whose agent herdr says is working. A blocked agent has its card instead, and
// a send no status has answered yet is only a guess, so neither shows it.
export function showsStop({ lens, agent, status }) {
  return lens === "chat" && STOP_AGENTS.includes(String(agent ?? "").toLowerCase()) && status === "working";
}

// What the composer's Send button does: Stop while Stop shows and the composer
// is empty, Send otherwise, wherever the focus is (a Chat cell picked by
// keyboard focuses the composer, and Stop must still be a click away). Text in
// the composer always gets Send, and so does a message just sent (`justSent`),
// so a quick second click never stops the work it starts.
export function sendButtonMode({ lens, agent, status, draft = "", justSent = false }) {
  return !justSent && String(draft ?? "").trim() === "" && showsStop({ lens, agent, status }) ? "stop" : "send";
}

// Whether Esc in the composer stops the agent, as the Stop button does. Only a
// plain Esc while Stop shows, and never while something else answers Esc: an
// IME composing, the @ file list, the find bar or a dialog.
export function composerEscapeStops({ key, isComposing = false, keyCode = 0, ctrlKey = false, altKey = false,
  metaKey = false, shiftKey = false, stopShown = false, ownedElsewhere = false }) {
  if (key !== "Escape" || isComposing || keyCode === 229) return false;
  if (ctrlKey || altKey || metaKey || shiftKey) return false;
  return stopShown && !ownedElsewhere;
}
