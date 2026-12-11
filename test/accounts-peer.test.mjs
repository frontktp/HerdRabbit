import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAdapter } from "../src/ai-account-adapters.mjs";
import { NO_HERDR, createAccountsPeer, parsePeerArguments, runningAgents } from "../src/accounts-peer.mjs";
import { LinkClient } from "../src/link-client.mjs";
import { SECRET, writeClaude } from "./fixtures/ai-accounts.mjs";

const quiet = { error() {}, log() {} };

async function windowsPc(t, { allow = ["127.0.0.1"], running = async () => [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), "herdrabbit-accounts-peer-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const live = claudeAdapter.locate(env);
  await writeClaude(live, { uuid: "uuid-a", email: "a@example.com", token: "a1" });
  const server = await createAccountsPeer({ host: "127.0.0.1", allow, env, running, logger: quiet });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  const address = `http://127.0.0.1:${server.address().port}`;
  // the hub's side, as the page on the other PC talks to a connected PC
  const hub = new LinkClient({ profile: { id: "pc", name: "swkim-home", address }, hubVersion: "1.4.70" });
  return { env, live, hub, address };
}

test("arguments: the port is opened on one address, to the PCs named", () => {
  assert.deepEqual(parsePeerArguments(["--host", "100.1.2.3", "--allow", "100.9.9.9, 100.8.8.8", "--name", "pc.ts.net"], {}),
    { host: "100.1.2.3", port: 38_788, allow: ["100.9.9.9", "100.8.8.8"], names: ["pc.ts.net"], herdr: false, help: false });
  assert.deepEqual(parsePeerArguments([], { HERDR_WEB_PEER_HOST: "100.1.2.3", HERDR_WEB_PEER_ADDRESSES: "100.9.9.9", HERDR_WEB_PEER_PORT: "40000" }).port, 40_000);
  assert.throws(() => parsePeerArguments(["--allow", "100.9.9.9"], {}), /--host is required/u);
  assert.throws(() => parsePeerArguments(["--host", "0.0.0.0", "--allow", "100.9.9.9"], {}), /one address/u);
  assert.throws(() => parsePeerArguments(["--host", "100.1.2.3"], {}), /--allow is required/u);
  assert.throws(() => parsePeerArguments(["--host", "100.1.2.3", "--allow", "x", "--port", "0"], {}), /--port/u);
});

test("a hub connects it like any PC: no sessions, its accounts listed and saved", async (t) => {
  const { hub } = await windowsPc(t);
  const snapshot = await hub.snapshot();
  assert.deepEqual(snapshot.workspaces, []);
  assert.deepEqual(snapshot.panes, []);
  assert.equal(hub.info().version !== null, true);

  const accounts = hub.aiAccounts();
  let { clis } = await accounts.list();
  assert.deepEqual(clis.map((cli) => cli.id), ["claude", "codex"]);
  assert.equal(clis[0].current.email, "a@example.com");
  const saved = await accounts.saveCurrent("claude");
  ({ clis } = await accounts.list());
  assert.equal(clis[0].current.id, saved.account.id);
  assert.doesNotMatch(JSON.stringify(clis), new RegExp(SECRET, "u"));
});

test("a hub switches its accounts, and is asked first while Claude runs", async (t) => {
  let pids = [];
  const { hub, env, live } = await windowsPc(t, { running: async (cli) => (cli === "claude" ? pids : []) });
  const accounts = hub.aiAccounts();
  await accounts.saveCurrent("claude");
  // b was added on the PC itself (bin/ai-accounts.mjs add); here it is put in place directly
  await writeClaude(live, { uuid: "uuid-b", email: "b@example.com", token: "b1" });
  await accounts.saveCurrent("claude");
  const { clis } = await accounts.list();
  const a = clis[0].accounts.find((account) => account.email === "a@example.com");

  pids = [4242];
  await assert.rejects(accounts.switch("claude", a.id), (error) => error.code === "agents_running");
  assert.match(await readFile(live.credentials, "utf8"), /refresh-b1/u);
  const switched = await accounts.switch("claude", a.id, { confirmRunning: true });
  assert.equal(switched.account.email, "a@example.com");
  assert.match(await readFile(live.credentials, "utf8"), /refresh-a1/u);
  assert.equal(JSON.parse(await readFile(live.global, "utf8")).oauthAccount.emailAddress, "a@example.com");
  assert.ok(env.HOME);
});

test("anything that needs Herdr is refused, and so is any address not allowed", async (t) => {
  const { address } = await windowsPc(t);
  const panes = await fetch(`${address}/api/link/panes/w1:p1/output`);
  assert.ok(panes.status >= 400 && panes.status < 600, `panes answered ${panes.status}`);
  assert.equal((await fetch(`${address}/`)).status, 404, "nothing outside /api/link/");

  const closed = await windowsPc(t, { allow: ["100.64.0.1"] });
  const refused = await fetch(`${closed.address}/api/link/ai-accounts`);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error.code, "peer_address_rejected");
});

test("running CLIs become the panes a switch warns about", async () => {
  const adapters = [{ id: "claude" }, { id: "codex" }];
  assert.deepEqual(await runningAgents(adapters, async (cli) => (cli === "claude" ? [7, 9] : [])), [
    { agent: "claude", paneId: "pid 7", label: null },
    { agent: "claude", paneId: "pid 9", label: null },
  ]);
  assert.deepEqual(await NO_HERDR.snapshot(), { herdr_sessions: [], workspaces: [], tabs: [], panes: [], agents: [] });
});

test("Windows: node-pty is given herdr's full path, found once", async () => {
  const { windowsExecutable } = await import("../src/accounts-peer.mjs");
  assert.equal(await windowsExecutable("herdr", "linux", async () => "never"), "herdr");
  assert.equal(await windowsExecutable("herdr", "win32", async () => "C:\\h\\herdr.exe"), "C:\\h\\herdr.exe");
  assert.equal(await windowsExecutable("herdr", "win32", async () => null), "herdr");
});

test("with Herdr, a hub reads the panes' conversations here: Chat is offered", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdrabbit-accounts-peer-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Herdr need not answer: the features are what a hub decides Chat by
  const env = { HOME: home, PATH: process.env.PATH, HERDR_BIN: join(home, "no-herdr") };
  const server = await createAccountsPeer({ host: "127.0.0.1", allow: ["127.0.0.1"], herdr: true, env, logger: quiet });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  const hello = await (await fetch(`http://127.0.0.1:${server.address().port}/api/link/hello`)).json();
  assert.ok(hello.features.includes("conversation"), JSON.stringify(hello.features));
});
