import assert from "node:assert/strict";
import test from "node:test";
import { commandEcho, taskNotification } from "../src/conversation/claude.mjs";
import { replDeliveries, replOutput } from "../src/conversation/claude-code-mode.mjs";

const quick = (read) => {
  const started = performance.now();
  read();
  assert.ok(performance.now() - started < 500, "read in near-linear time");
};

test("Code Mode output and task notices with runs of unclosed tags read in near-linear time", () => {
  quick(() => replOutput(`<repl-output>${"<log ".repeat(40_000)}</repl-output>`));
  quick(() => replDeliveries(`<system>authentic event nonces for this delivery: A — x</system>\n<event nonce="A" kind="repl-eval" eval="1">${"<result ".repeat(25_000)}`));
  quick(() => taskNotification(`<task-notification>${"<task-id>".repeat(22_000)}</task-notification>`));
  assert.equal(replOutput('<repl-output eval="2"><log level="info">a</log><result>b</result></repl-output>').output, "a\nb");
  assert.equal(taskNotification("<task-notification>\n<task-id>t1</task-id>\n<summary>Agent \"x\" finished</summary>\n<result>ok</result>\n</task-notification>").summary, 'Agent "x" finished');
});

test("a command echo reads tag after tag in linear time, and anything else after the tags is no echo", () => {
  assert.equal(commandEcho("<command-message>tdd</command-message>\n<command-name>/tdd</command-name>\n<command-args>parser</command-args>"), "/tdd parser");
  assert.equal(commandEcho("<command-name>/tdd</command-name> trailing words"), null);
  assert.equal(commandEcho("<command-name>/tdd</command-name><command-args>x"), null);
  const crafted = `${"<command-name>/a</command-name>".repeat(5000)}x`;
  const started = performance.now();
  assert.equal(commandEcho(crafted), null);
  assert.ok(performance.now() - started < 500, "no exponential backtracking");
});
