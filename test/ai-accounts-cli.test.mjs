import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claudeAdapter } from "../src/ai-account-adapters.mjs";
import { accountsDirectory, main, parseArguments, runningProcessesFromTasklist } from "../src/ai-accounts-cli.mjs";
import { SECRET, writeClaude } from "./fixtures/ai-accounts.mjs";

async function pc(t) {
  const home = await mkdtemp(join(tmpdir(), "herdrabbit-accounts-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const live = claudeAdapter.locate(env);
  await writeClaude(live, { uuid: "uuid-a", email: "a@example.com", token: "a1" });
  return { home, env, live };
}

async function run(env, argv, extra = {}) {
  const lines = [];
  const code = await main(argv, { env, out: (line) => lines.push(line), running: async () => [], ...extra });
  return { code, text: lines.join("\n") };
}

// what `claude auth login` leaves in the directory it was pointed at
const signsInAs = (identity) => async (adapter, directory, env) =>
  writeClaude(adapter.locate({ ...env, [adapter.homeEnv]: directory }), identity);

test("arguments: claude and list by default, and refusals", () => {
  assert.deepEqual(parseArguments([]), { cli: "claude", force: false, help: false, command: "list", target: undefined });
  assert.deepEqual(parseArguments(["--cli", "codex", "switch", "2", "--force"]),
    { cli: "codex", force: true, help: false, command: "switch", target: "2" });
  assert.throws(() => parseArguments(["--cli", "nope"]), /Unknown CLI/u);
  assert.throws(() => parseArguments(["--what"]), /Unknown option/u);
  assert.throws(() => parseArguments(["switch", "1", "2"]), /Too many/u);
});

test("keeps sign-ins where the HerdRabbit page does, or where the variable says", () => {
  assert.equal(accountsDirectory({ HOME: "/h" }), join("/h", ".config", "herdr-bridge", "ai-accounts"));
  assert.equal(accountsDirectory({ USERPROFILE: "/u" }), join("/u", ".config", "herdr-bridge", "ai-accounts"));
  assert.equal(accountsDirectory({ HOME: "/h", HERDR_WEB_AI_ACCOUNTS_DIR: "/x/y" }), resolve("/x/y"));
});

test("list shows an unsaved live account, save keeps it", async (t) => {
  const { env } = await pc(t);
  let result = await run(env, ["list"]);
  assert.equal(result.code, 0);
  assert.match(result.text, /a@example\.com .*not saved yet/u);

  result = await run(env, ["save"]);
  assert.match(result.text, /^Saved a@example\.com/u);
  result = await run(env, []);
  assert.match(result.text, /\* 1 {2}a@example\.com · a@example\.com org · max {2}\(signed in\)/u);
});

test("add signs in apart from the live account, switch and switch back", async (t) => {
  const { env, live } = await pc(t);
  const before = await readFile(live.credentials, "utf8");
  let result = await run(env, ["add"], { login: signsInAs({ uuid: "uuid-b", email: "b@example.com", token: "b1" }) });
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /Saved b@example\.com.*switch b@example\.com/su);
  assert.equal(await readFile(live.credentials, "utf8"), before, "adding leaves the live sign-in alone");
  assert.deepEqual(await readdir(join(accountsDirectory(env), "staging", "claude")), [], "the sign-in folder is gone");

  result = await run(env, ["switch", "b@example.com"]);
  assert.match(result.text, /Now signed in as b@example\.com/u);
  assert.match(await readFile(live.credentials, "utf8"), /refresh-b1/u);
  const global = JSON.parse(await readFile(live.global, "utf8"));
  assert.equal(global.oauthAccount.emailAddress, "b@example.com");

  // the old account was saved on the way out, so it is number 1 by email
  result = await run(env, ["list"]);
  assert.match(result.text, / {3}1 {2}a@example\.com/u);
  assert.match(result.text, /\* 2 {2}b@example\.com/u);
  result = await run(env, ["switch", "1"]);
  assert.match(result.text, /Now signed in as a@example\.com/u);
  result = await run(env, ["switch", "1"]);
  assert.match(result.text, /Already signed in/u);
});

test("switch refuses while the CLI runs, unless forced", async (t) => {
  const { env, live } = await pc(t);
  await run(env, ["add"], { login: signsInAs({ uuid: "uuid-b", email: "b@example.com", token: "b1" }) });
  const before = await readFile(live.credentials, "utf8");
  let result = await run(env, ["switch", "b@example.com"], { running: async () => [4242] });
  assert.equal(result.code, 3);
  assert.match(result.text, /pid 4242/u);
  assert.equal(await readFile(live.credentials, "utf8"), before);

  result = await run(env, ["switch", "b@example.com", "--force"], { running: async () => [4242] });
  assert.equal(result.code, 0);
  assert.match(await readFile(live.credentials, "utf8"), /refresh-b1/u);
});

test("a sign-in that never finished leaves nothing behind", async (t) => {
  const { env } = await pc(t);
  await assert.rejects(run(env, ["add"], { login: async () => 1 }), { code: "login_incomplete" });
  assert.deepEqual(await readdir(join(accountsDirectory(env), "staging", "claude")), []);
});

test("remove forgets a saved copy but not the live one; unknown names are refused", async (t) => {
  const { env } = await pc(t);
  await run(env, ["save"]);
  await run(env, ["add"], { login: signsInAs({ uuid: "uuid-b", email: "b@example.com", token: "b1" }) });
  await assert.rejects(run(env, ["remove", "a@example.com"]), { code: "account_active" });
  await assert.rejects(run(env, ["switch", "c@example.com"]), /No saved Claude Code account/u);
  let result = await run(env, ["remove", "2"]);
  assert.match(result.text, /Removed the saved copy of b@example\.com/u);
  result = await run(env, ["list"]);
  assert.doesNotMatch(result.text, /b@example\.com/u);
});

test("no token reaches the output", async (t) => {
  const { env } = await pc(t);
  const outputs = [];
  for (const argv of [["list"], ["save"], ["list"]]) outputs.push((await run(env, argv)).text);
  outputs.push((await run(env, ["add"], { login: signsInAs({ uuid: "uuid-b", email: "b@example.com", token: "b1" }) })).text);
  outputs.push((await run(env, ["switch", "2"])).text);
  assert.doesNotMatch(outputs.join("\n"), new RegExp(SECRET, "u"));
});

test("usage prints each limit the CLI reports", async (t) => {
  const { env } = await pc(t);
  const result = await run(env, ["usage"], {
    usageReaders: { claude: async () => ({ meters: [{ label: "Session", usedPercent: 16, resetsAt: null, resetsText: "Nov 11, 10:50am", detail: null }], notes: ["n"] }) },
  });
  assert.equal(result.text, "Session: 16% used · resets Nov 11, 10:50am\nn");
});

test("reads Windows tasklist CSV, and its no-match line", () => {
  assert.deepEqual(runningProcessesFromTasklist('"claude.exe","1234","Console","1","300,000 K"\r\n"claude.exe","88","Console","1","1 K"\r\n'), [1234, 88]);
  assert.deepEqual(runningProcessesFromTasklist("INFO: No tasks are running which match the specified criteria.\r\n"), []);
});
