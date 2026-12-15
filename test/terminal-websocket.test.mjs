import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { MAX_WATCHED_CONVERSATIONS, MAX_WATCHED_PROMPTS, deliveredLedger } from "../src/terminal-websocket.mjs";

async function fixture(context, overrides = {}, { attachments = null, prompts = null } = {}) {
  let output = "prompt";
  let authenticated = true;
  const endedListeners = new Set();
  const writes = [];
  const requests = [];
  let inFlight = 0;
  let maximum = 0;
  const record = async item => {
    inFlight++;
    maximum = Math.max(maximum, inFlight);
    await new Promise(resolve => setTimeout(resolve, 15));
    writes.push(item);
    output += item.text || item.keys.join();
    inFlight--;
  };
  const app = createHerdrHttpServer({
    csrfToken: "csrf",
    auth: { required: true, hasValidSession: cookie => authenticated && /^session=valid(;|$)/u.test(cookie ?? ""),
      hasValidLaunchToken: token => authenticated && token === "launch",
      onSessionsEnded: listener => { endedListeners.add(listener); return () => endedListeners.delete(listener); } },
    herdr: { async readPane() { return output; }, async sendText(paneId, text, options) { await record({ paneId, text, ...options }); },
      async sendKeys(paneId, keys) { await record({ paneId, keys }); }, ...overrides },
    notificationMonitor: { recordRequest(...args) { requests.push(args); } },
    logger: { error() {} },
    attachments,
    prompts,
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => new Promise(resolve => app.server.close(resolve)));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  async function connect(auth = { type: "auth", csrf: "csrf", launchToken: "launch" }, { signIn = null } = {}) {
    const cookie = signIn ? `session=valid; herdr_session=${signIn}` : "session=valid";
    const ws = new WebSocket(origin.replace("http", "ws") + "/api/terminal", { origin, headers: { Cookie: cookie } });
    const messages = [];
    const waiting = [];
    ws.on("error", () => {});
    ws.on("message", bytes => {
      const message = JSON.parse(bytes.toString());
      messages.push(message);
      for (const waiter of [...waiting]) if (waiter.predicate(message)) {
        waiting.splice(waiting.indexOf(waiter), 1); clearTimeout(waiter.timer); waiter.resolve(message);
      }
    });
    await once(ws, "open");
    const wait = predicate => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: setTimeout(() => reject(new Error("Missing socket message")), 2000) };
        waiting.push(waiter);
      });
    };
    ws.send(JSON.stringify(auth));
    return { ws, messages, wait, send: message => ws.send(JSON.stringify(message)) };
  }
  return { connect, writes, requests, origin, max: () => maximum, expire: () => { authenticated = false; },
    endSessions: () => { authenticated = false; for (const listener of endedListeners) listener(); } };
}

test("a keys message passes the Stop mark to the pane", async (context) => {
  const delivered = [];
  const app = await fixture(context, { async sendKeys(paneId, keys, options) { delivered.push({ paneId, keys, ...options }); } });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", keys: ["esc"], stop: true });
  await client.wait(message => message.type === "ack" && message.id === 1);
  client.send({ type: "input", id: 2, paneId: "w1:p1", keys: ["esc"] });
  await client.wait(message => message.type === "ack" && message.id === 2);
  assert.deepEqual(delivered, [
    { paneId: "w1:p1", keys: ["esc"], stop: true },
    { paneId: "w1:p1", keys: ["esc"], stop: false },
  ]);
});

test("WebSocket streams a baseline and deltas, preserving input order without client ACK waits", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "watch", paneId: "w1:p1", lines: 200 });
  const baseline = await client.wait(message => message.type === "output");
  assert.equal(baseline.update, "replace");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "ㅎ" });
  client.send({ type: "input", id: 2, paneId: "w1:p1", text: "\x7f한" });
  client.send({ type: "input", id: 3, paneId: "w1:p1", keys: ["tab"] });
  client.send({ type: "input", id: 4, paneId: "w1:p1", text: "message", submit: true });
  await client.wait(message => message.type === "ack" && message.id === 4);
  assert.deepEqual(app.writes.map(item => item.text || item.keys), ["ㅎ", "\x7f한", ["tab"], "message"]);
  assert.equal(app.max(), 1);
  assert.deepEqual(app.requests, [["w1:p1", "message"]]);
  await client.wait(message => message.type === "output" && message.revision !== baseline.revision);
});

test("WebSocket refuses missing launch auth and rejects cross-origin upgrades", async context => {
  const app = await fixture(context);
  const client = await app.connect({ type: "auth", csrf: "csrf" });
  const [code] = await once(client.ws, "close");
  assert.equal(code, 4001);
  assert.equal(app.writes.length, 0);
  const ws = new WebSocket(app.origin.replace("http", "ws") + "/api/terminal", {
    origin: "https://untrusted.invalid", headers: { Cookie: "session=valid" },
  });
  ws.on("error", () => {});
  const [, response] = await once(ws, "unexpected-response");
  assert.equal(response.statusCode, 403);
  ws.terminate();
});

test("WebSocket revalidates login before accepting input", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  app.expire();
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "must not write" });
  await once(client.ws, "close");
  assert.equal(app.writes.length, 0);
});

test("an ended sign-in closes its terminal socket at once, without waiting for a message", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  const closed = once(client.ws, "close");
  app.endSessions();
  const [code] = await closed;
  assert.equal(code, 4001);
});

test("a failed terminal write discards the queued Enter and never replays it", async context => {
  const attempted = [];
  const app = await fixture(context, { async sendText(_paneId, text) { attempted.push(text); throw new Error("Disconnected"); },
    async sendKeys() { attempted.push("unexpected Enter"); } });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "command" });
  client.send({ type: "input", id: 2, paneId: "w1:p1", keys: ["enter"] });
  await once(client.ws, "close");
  assert.deepEqual(attempted, ["command"]);
});

test("a burst behind a slow PTY write drains without per-keystroke delay", async context => {
  let release;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const delivered = [];
  const app = await fixture(context, {
    async sendText(paneId, text) {
      if (!delivered.length) { started(); await blocked; }
      await new Promise(resolve => setTimeout(resolve, 40));
      delivered.push(text);
    },
  });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "a" });
  await entered;
  for (let id = 2; id <= 31; id++) {
    client.send({ type: "input", id, paneId: "w1:p1", text: id % 2 ? "\x7f한" : "ㅎ" });
  }
  client.ws.ping();
  await once(client.ws, "pong"); // All preceding input frames have reached the server.
  const before = performance.now();
  release();
  await client.wait(message => message.type === "ack" && message.id === 31);
  const elapsed = performance.now() - before;
  assert.equal(delivered.join(""), "a" + "ㅎ\x7f한".repeat(15));
  assert(elapsed < 500, `queued input took ${Math.round(elapsed)}ms to drain`);
});

test("batched input preserves keys, submissions, pane boundaries and every acknowledgement", async context => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const delivered = [];
  const app = await fixture(context, {
    async sendText(paneId, text, { submit }) {
      if (!delivered.length) { started(); await blocked; }
      delivered.push({ paneId, text, submit });
    },
    async sendKeys(paneId, keys) { delivered.push({ paneId, keys }); },
  });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "first" });
  await entered;
  const inputs = [
    { text: "a" }, { text: "b" }, { keys: ["tab"] },
    { text: "c" }, { text: "run", submit: true }, { text: "d" },
    { paneId: "w2:p1", text: "e" }, { text: "f".repeat(8000) }, { text: "g" },
  ];
  inputs.forEach((item, index) => client.send({ type: "input", paneId: "w1:p1", id: index + 2, ...item }));
  client.ws.ping(); await once(client.ws, "pong"); release();
  await client.wait(message => message.type === "ack" && message.id === 10);
  assert.deepEqual(delivered, [
    { paneId: "w1:p1", text: "first", submit: false },
    { paneId: "w1:p1", text: "ab", submit: false },
    { paneId: "w1:p1", keys: ["tab"] },
    { paneId: "w1:p1", text: "c", submit: false },
    { paneId: "w1:p1", text: "run", submit: true },
    { paneId: "w1:p1", text: "d", submit: false },
    { paneId: "w2:p1", text: "e", submit: false },
    { paneId: "w1:p1", text: "f".repeat(8000), submit: false },
    { paneId: "w1:p1", text: "g", submit: false },
  ]);
  assert.deepEqual(client.messages.filter(message => message.type === "ack").map(message => message.id),
    Array.from({ length: 10 }, (_, index) => index + 1));
  assert.deepEqual(app.requests, [["w1:p1", "run"]]);
});

test("an attached pane streams herdr's own terminal: typing and size go to its pty, a watcher only reads", async context => {
  const ptys = [];
  const attachments = new PaneAttachments({
    log: () => {},
    options: { holdMs: 5 },
    resolveTerminal: async () => ({ command: "herdr", args: ["terminal", "attach", "term_1"], env: {}, terminalId: "term_1" }),
    spawnPty: options => {
      const pty = { options, written: [], sizes: [], exited: new Promise(() => {}),
        write(data) { this.written.push(data); }, resize(cols, rows) { this.sizes.push([cols, rows]); },
        pause() {}, resume() {}, kill() {} };
      ptys.push(pty);
      setTimeout(() => options.onData("\x1b[?1049hscreen"), 5);
      return pty;
    },
  });
  const app = await fixture(context, {}, { attachments });
  const desk = await app.connect();
  await desk.wait(message => message.type === "ready");
  desk.send({ type: "attach", paneId: "w1:p1", cols: 100, rows: 30 });
  await desk.wait(message => message.type === "input-ready");
  const data = await desk.wait(message => message.type === "pty-data");
  assert.equal(data.data, "\x1b[?1049hscreen");
  desk.send({ type: "pty-input", paneId: "w1:p1", data: "ls\r" });
  desk.send({ type: "resize", paneId: "w1:p1", cols: 90, rows: 25 });
  desk.send({ type: "pty-ack", paneId: "w1:p1", streamId: data.flow.stream_id, offset: data.flow.offset });

  const phone = await app.connect();
  await phone.wait(message => message.type === "ready");
  phone.send({ type: "role", mode: "observe" });
  phone.send({ type: "attach", paneId: "w1:p1", cols: 40, rows: 20 });
  await phone.wait(message => message.type === "pane-geometry" && message.cols === 90);
  phone.send({ type: "pty-input", paneId: "w1:p1", data: "rm\r" });
  await phone.wait(message => message.type === "pty-input-dropped");
  assert.deepEqual(ptys[0].written, ["ls\r"]);
  assert.deepEqual(ptys[0].sizes.at(-1), [90, 25]);
  assert.deepEqual(app.requests, [["w1:p1", "Enter in the terminal"]], "Enter typed in the terminal is noted, never what was typed");
  assert.equal(ptys.length, 1);
});

test("a pane that cannot attach says so, and the page keeps the screen-text view", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "attach", paneId: "w1:p1", cols: 80, rows: 24 });
  assert.deepEqual(await client.wait(message => message.type === "attach-unavailable"), { type: "attach-unavailable", pane_id: "w1:p1", code: "attach_unsupported" });
});

test("a message sent while the pane asks for a password is marked secret and records no request", async context => {
  let screen = "$ sudo apt update\n[sudo] password for alice: ";
  const app = await fixture(context, { async readPane() { return screen; } });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "hunter2", submit: true });
  assert.deepEqual(await client.wait(message => message.type === "ack" && message.id === 1), { type: "ack", id: 1, secret: true });
  assert.deepEqual(app.requests, []);
  screen = "$ ";
  client.send({ type: "input", id: 2, paneId: "w1:p1", text: "ls", submit: true });
  assert.deepEqual(await client.wait(message => message.type === "ack" && message.id === 2), { type: "ack", id: 2 });
  assert.deepEqual(app.requests, [["w1:p1", "ls"]]);
});

test("a detach that arrives while the attach is still looking up its terminal leaves nothing attached", async context => {
  let release;
  const lookup = new Promise(resolve => { release = resolve; });
  const ptys = [];
  const attachments = new PaneAttachments({
    log: () => {},
    options: { holdMs: 5 },
    resolveTerminal: async () => { await lookup; return { command: "herdr", args: ["terminal", "attach", "term_1"], env: {}, terminalId: "term_1" }; },
    spawnPty: options => {
      let exit;
      const pty = { options, exited: new Promise(resolve => { exit = resolve; }), killed: false,
        write() {}, resize() {}, pause() {}, resume() {}, kill() { this.killed = true; exit(); } };
      ptys.push(pty);
      return pty;
    },
  });
  const app = await fixture(context, {}, { attachments });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "attach", paneId: "w1:p1", cols: 80, rows: 24 });
  client.send({ type: "detach", paneId: "w1:p1" });
  await new Promise(resolve => setTimeout(resolve, 30));
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ptys.length, 1);
  assert.equal(ptys[0].killed, true, "nobody wants the pane any more");
});

test("the password check reads the pane's unwrapped lines, so a prompt the terminal wrapped is still one line", async context => {
  const reads = [];
  // herdr joins rows the terminal soft-wrapped when it reads recent-unwrapped.
  const prompt = "Enter passphrase for key '/home/alice/.ssh/id_ed25519_with_a_rather_long_name_for_this_machine':";
  const app = await fixture(context, { async readPane(paneId, options) { reads.push(options); return `$ git fetch\n${prompt} `; } });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "correct horse", submit: true });
  assert.equal((await client.wait(message => message.type === "ack" && message.id === 1)).secret, true);
  assert.deepEqual(app.requests, []);
  assert.deepEqual(reads[0], { lines: 4, format: "text" });
});

test("one socket keeps only a few panes attached at once", async context => {
  const attachments = new PaneAttachments({
    log: () => {},
    options: { holdMs: 5 },
    resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", paneId], env: {}, terminalId: paneId }),
    spawnPty: options => ({ options, exited: new Promise(() => {}), write() {}, resize() {}, pause() {}, resume() {}, kill() {} }),
  });
  const app = await fixture(context, {}, { attachments });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  for (const pane of ["w1:p1", "w1:p2", "w1:p3", "w1:p4", "w1:p5"]) client.send({ type: "attach", paneId: pane, cols: 80, rows: 24 });
  assert.deepEqual(await client.wait(message => message.type === "attach-unavailable"), { type: "attach-unavailable", pane_id: "w1:p5", code: "busy" });
  client.send({ type: "detach", paneId: "w1:p1" });
  client.send({ type: "attach", paneId: "w1:p5", cols: 80, rows: 24 });
  await client.wait(message => message.type === "pane-geometry" && message.pane_id === "w1:p5");
});

test("one socket watches the prompt cards and conversations of a split's every Chat cell, and refuses past a few more", async context => {
  // a view split shows at most 6 tiles (public/view-split.js, MAX_TILES)
  assert.ok(MAX_WATCHED_PROMPTS >= 6 && MAX_WATCHED_CONVERSATIONS >= 6);
  const watching = new Set();
  const prompts = {
    watch(paneId) { watching.add(paneId); return () => watching.delete(paneId); },
    nudge() {},
    stop() {},
  };
  const app = await fixture(context, { async snapshot() { return { workspaces: [], tabs: [], panes: [], agents: [] }; } }, { prompts });
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  const panes = Array.from({ length: MAX_WATCHED_PROMPTS + 1 }, (_, n) => `w1:p${n + 1}`);
  for (const pane of panes) client.send({ type: "watch-prompt", paneId: pane });
  const last = panes.at(-1);
  assert.deepEqual(await client.wait(message => message.type === "prompt-unavailable"), { type: "prompt-unavailable", pane_id: last, code: "busy" });
  assert.equal(watching.size, MAX_WATCHED_PROMPTS);
  // one let go makes room
  client.send({ type: "unwatch-prompt", paneId: "w1:p1" });
  client.send({ type: "watch-prompt", paneId: last });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(watching.has(last));
  assert.equal(client.messages.filter(message => message.type === "prompt-unavailable").length, 1);

  for (const pane of panes) client.send({ type: "watch-conversation", paneId: pane });
  assert.deepEqual(await client.wait(message => message.type === "conversation-unavailable"),
    { type: "conversation-unavailable", pane_id: last, code: "busy" });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(client.messages.filter(message => message.type === "conversation-unavailable").length, 1);
});

test("the server says it answers pings, and answers each", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  const ready = await client.wait(message => message.type === "ready");
  assert.equal(ready.ping, true);
  client.send({ type: "ping", id: 7 });
  assert.equal((await client.wait(message => message.type === "pong")).id, 7);
});

test("a message sent again under its key, on another socket, is typed once and acknowledged on both", async context => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const typed = [];
  const app = await fixture(context, { async sendText(paneId, text) { typed.push(text); await gate; } });
  // The first copy: its socket is let go before the slow delivery ends.
  const first = await app.connect();
  await first.wait(message => message.type === "ready");
  first.send({ type: "input", id: 1, paneId: "w1:p1", text: "deploy", submit: true, key: "page-1" });
  while (typed.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  first.ws.close();
  await once(first.ws, "close");
  // The page sends it again on a new socket while the first is still on its way.
  const second = await app.connect();
  await second.wait(message => message.type === "ready");
  second.send({ type: "input", id: 1, paneId: "w1:p1", text: "deploy", submit: true, key: "page-1" });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(second.messages.some(message => message.type === "ack"), false, "not acknowledged before it is delivered");
  release();
  await second.wait(message => message.type === "ack" && message.id === 1);
  // Once more, after it was delivered: acknowledged at once.
  second.send({ type: "input", id: 2, paneId: "w1:p1", text: "deploy", submit: true, key: "page-1" });
  await second.wait(message => message.type === "ack" && message.id === 2);
  // Another key is another message.
  second.send({ type: "input", id: 3, paneId: "w1:p1", text: "deploy", submit: true, key: "page-2" });
  await second.wait(message => message.type === "ack" && message.id === 3);
  assert.deepEqual(typed, ["deploy", "deploy"]);
  assert.equal(app.requests.length, 2, "a request noted per delivery, not per copy");
});

test("a copy of a message whose delivery failed is typed", async context => {
  let fail = true;
  const typed = [];
  const app = await fixture(context, { async sendText(paneId, text) { typed.push(text); if (fail) throw new Error("Herdr is down"); } });
  const first = await app.connect();
  await first.wait(message => message.type === "ready");
  first.send({ type: "input", id: 1, paneId: "w1:p1", text: "again", submit: true, key: "page-9" });
  await once(first.ws, "close");
  fail = false;
  const second = await app.connect();
  await second.wait(message => message.type === "ready");
  second.send({ type: "input", id: 1, paneId: "w1:p1", text: "again", submit: true, key: "page-9" });
  await second.wait(message => message.type === "ack" && message.id === 1);
  assert.deepEqual(typed, ["again", "again"]);
});

test("a key that is not a short string is refused", async context => {
  const app = await fixture(context);
  const client = await app.connect();
  await client.wait(message => message.type === "ready");
  client.send({ type: "input", id: 1, paneId: "w1:p1", text: "x", key: 5 });
  await once(client.ws, "close");
});

test("a message left in the queue when its socket stopped is typed when sent again", async context => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const typed = [];
  const app = await fixture(context, { async sendText(paneId, text) { typed.push(text); if (text === "one") await gate; } });
  const first = await app.connect();
  await first.wait(message => message.type === "ready");
  first.send({ type: "input", id: 1, paneId: "w1:p1", text: "one", submit: true, key: "k-1" });
  first.send({ type: "input", id: 2, paneId: "w1:p1", text: "two", submit: true, key: "k-2" });
  while (typed.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 30));
  first.ws.close();
  await once(first.ws, "close");
  await new Promise(resolve => setTimeout(resolve, 30));
  release();
  const second = await app.connect();
  await second.wait(message => message.type === "ready");
  second.send({ type: "input", id: 1, paneId: "w1:p1", text: "two", submit: true, key: "k-2" });
  await second.wait(message => message.type === "ack" && message.id === 1);
  assert.deepEqual(typed, ["one", "two"]);
});

test("a key counts only with its sign-in, pane and words", async context => {
  const typed = [];
  const app = await fixture(context, { async sendText(paneId, text) { typed.push(`${paneId} ${text}`); } });
  const a = await app.connect(undefined, { signIn: "alice" });
  await a.wait(message => message.type === "ready");
  a.send({ type: "input", id: 1, paneId: "w1:p1", text: "aaa", submit: true, key: "same" });
  await a.wait(message => message.type === "ack" && message.id === 1);
  // another pane, other words, another sign-in: each is typed
  a.send({ type: "input", id: 2, paneId: "w1:p2", text: "aaa", submit: true, key: "same" });
  await a.wait(message => message.type === "ack" && message.id === 2);
  a.send({ type: "input", id: 3, paneId: "w1:p1", text: "bbb", submit: true, key: "same" });
  await a.wait(message => message.type === "ack" && message.id === 3);
  const b = await app.connect(undefined, { signIn: "bob" });
  await b.wait(message => message.type === "ready");
  b.send({ type: "input", id: 1, paneId: "w1:p1", text: "aaa", submit: true, key: "same" });
  await b.wait(message => message.type === "ack" && message.id === 1);
  // the same sign-in, pane and words: acknowledged, not typed again
  const again = await app.connect(undefined, { signIn: "alice" });
  await again.wait(message => message.type === "ready");
  again.send({ type: "input", id: 1, paneId: "w1:p1", text: "aaa", submit: true, key: "same" });
  await again.wait(message => message.type === "ack" && message.id === 1);
  assert.deepEqual(typed, ["w1:p1 aaa", "w1:p2 aaa", "w1:p1 bbb", "w1:p1 aaa"]);
});

test("delivered messages are forgotten after a while or past a number, on their way or not", () => {
  let clock = 0;
  const ledger = deliveredLedger({ keepMs: 100, maxKeys: 2, now: () => clock });
  const heard = [];
  const first = ledger.remember("a");
  first.waiting.push((ok) => heard.push(ok));
  ledger.remember("b");
  ledger.remember("c");
  assert.equal(ledger.get("a"), null, "past the number, the oldest goes though still on its way");
  assert.equal(ledger.size, 2);
  ledger.settle(first, true, false);
  assert.deepEqual(heard, [true], "its waiters still hear of it");
  ledger.settle(first, false, false);
  assert.deepEqual(heard, [true], "settled once");
  clock = 101;
  assert.equal(ledger.get("b"), null, "past the time, one still on its way goes too");
  assert.equal(ledger.size, 0);
  const failed = ledger.remember("d");
  ledger.settle(failed, false, false);
  assert.equal(ledger.get("d"), null, "a failed delivery is forgotten, so a copy is typed");
});
