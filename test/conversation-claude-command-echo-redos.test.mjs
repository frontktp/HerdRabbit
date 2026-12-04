import assert from "node:assert/strict";
import test from "node:test";
import { commandEcho } from "../src/conversation/claude.mjs";

test("a command echo reads tag after tag in linear time, and anything else after the tags is no echo", () => {
  assert.equal(commandEcho("<command-message>tdd</command-message>\n<command-name>/tdd</command-name>\n<command-args>parser</command-args>"), "/tdd parser");
  assert.equal(commandEcho("<command-name>/tdd</command-name> trailing words"), null);
  assert.equal(commandEcho("<command-name>/tdd</command-name><command-args>x"), null);
  const crafted = `${"<command-name>/a</command-name>".repeat(5000)}x`;
  const started = performance.now();
  assert.equal(commandEcho(crafted), null);
  assert.ok(performance.now() - started < 500, "no exponential backtracking");
});
