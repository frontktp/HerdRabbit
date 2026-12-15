import test from "node:test";
import assert from "node:assert/strict";
import { terminalConnection } from "../public/terminal-connection.js";

test("reconnection restores the screen subscription but never replays unacknowledged input", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const frames = [];
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput: frame => frames.push(frame),
    onDisconnect() {}, onAuthenticationRequired() {} });
  connection.select("w1:p1", 200);
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  sockets[0].receive({ type: "output", paneId: "w1:p1", requestedLines: 200, update: "replace", output: "old", revision: "1" });
  const sent = connection.send({ paneId: "w1:p1", text: "command" });
  const rejected = assert.rejects(sent, /not resent/);
  sockets[0].close();
  await rejected;
  await new Promise(resolve => setTimeout(resolve, 280));
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].receive({ type: "ready" });
  assert.deepEqual(sockets[1].sent.map(message => message.type), ["auth", "watch", "watch-statuses"]);
  sockets[1].receive({ type: "output", paneId: "w1:p1", requestedLines: 200, update: "replace", output: "current", revision: "2" });
  assert.equal(frames.at(-1).output, "current");
  connection.pause();
});

test("an attached pane is attached again after a reconnect, and its traffic goes to the attach listeners", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  const received = [];
  let reconnects = 0;
  connection.onAttach(message => received.push(message.type));
  connection.onReconnect(() => { reconnects += 1; connection.attach("w1:p1", { cols: 80, rows: 24 }); });
  connection.attach("w1:p1", { cols: 80, rows: 24 });
  connection.ptyInput("w1:p1", "dropped before the socket is ready");
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  assert.equal(reconnects, 1);
  connection.ptyInput("w1:p1", "ls\r");
  connection.acknowledge("w1:p1", "stream", 10);
  sockets[0].receive({ type: "pty-data", pane_id: "w1:p1", data: "x" });
  sockets[0].receive({ type: "attach-held", pane_id: "w1:p1" });
  assert.deepEqual(received, ["pty-data", "attach-held"]);
  assert.deepEqual(sockets[0].sent.map(message => message.type), ["auth", "watch-statuses", "attach", "pty-input", "pty-ack"]);
  assert.equal(sockets[0].sent.find(message => message.type === "pty-input").data, "ls\r", "nothing typed before the socket was ready is sent late");

  sockets[0].close();
  await new Promise(resolve => setTimeout(resolve, 280));
  sockets[1].open();
  sockets[1].receive({ type: "ready" });
  assert.equal(reconnects, 2);
  assert.deepEqual(sockets[1].sent.map(message => message.type), ["auth", "watch-statuses", "attach"]);
  connection.detach("w1:p1");
  assert.equal(sockets[1].sent.at(-1).type, "detach");
  connection.pause();
});

test("a page back from the background connects again for the pane it still shows", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1000 }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  connection.onReconnect(() => connection.attach("w1:p1", { cols: 80, rows: 24 }));
  connection.attach("w1:p1", { cols: 80, rows: 24 });
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  connection.pause();
  await new Promise(resolve => setTimeout(resolve, 280));
  assert.equal(sockets.length, 1, "a paused page stays disconnected");
  connection.resume();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].receive({ type: "ready" });
  assert.equal(sockets[1].sent.at(-1).type, "attach");
  connection.pause();
});

test("a watched conversation is asked for on every socket, and only its changes are heard", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  const heard = [];
  connection.onConversation(message => heard.push(message));
  // A chat alone opens the socket: no terminal needs to be attached.
  connection.watchConversation("w1:p1");
  connection.watchConversation("w1:p1");
  assert.equal(sockets.length, 1);
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  assert.deepEqual(sockets[0].sent.filter(message => message.type === "watch-conversation"), [{ type: "watch-conversation", paneId: "w1:p1" }]);
  sockets[0].receive({ type: "conversation-changed", pane_id: "w1:p1", signature: "a" });
  sockets[0].receive({ type: "conversation-changed", pane_id: "w9:p9", signature: "b" });
  assert.deepEqual(heard.map(message => message.signature), ["a"]);

  sockets[0].close();
  await new Promise(resolve => setTimeout(resolve, 280));
  sockets[1].open();
  sockets[1].receive({ type: "ready" });
  assert.deepEqual(sockets[1].sent.map(message => message.type), ["auth", "watch-statuses", "watch-conversation"]);
  connection.unwatchConversation("w1:p1");
  assert.deepEqual(sockets[1].sent.at(-1), { type: "unwatch-conversation", paneId: "w1:p1" });
  sockets[1].receive({ type: "conversation-changed", pane_id: "w1:p1", signature: "c" });
  assert.equal(heard.length, 1, "nothing is heard once unwatched");
  connection.unwatchConversation("w1:p1");
  assert.equal(sockets[1].sent.filter(message => message.type === "unwatch-conversation").length, 1);
  connection.pause();
});

test("a watched prompt is asked for on every socket, only its cards are heard, and unwatching stops it", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  const heard = [];
  connection.onPrompt(message => heard.push(message));
  connection.watchPrompt("w1:p1");
  connection.watchPrompt("w1:p1");
  assert.equal(sockets.length, 1, "a prompt alone opens the socket");
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  assert.deepEqual(sockets[0].sent.filter(message => message.type === "watch-prompt"), [{ type: "watch-prompt", paneId: "w1:p1" }]);
  sockets[0].receive({ type: "prompt", pane_id: "w1:p1", card: { id: "a" } });
  sockets[0].receive({ type: "prompt", pane_id: "w9:p9", card: { id: "b" } });
  sockets[0].receive({ type: "prompt-unavailable", pane_id: "w1:p1", code: "busy" });
  assert.deepEqual(heard.map(message => [message.type, message.card?.id ?? message.code]), [["prompt", "a"], ["prompt-unavailable", "busy"]]);

  sockets[0].close();
  await new Promise(resolve => setTimeout(resolve, 280));
  sockets[1].open();
  sockets[1].receive({ type: "ready" });
  assert.ok(sockets[1].sent.some(message => message.type === "watch-prompt" && message.paneId === "w1:p1"), "asked for again on the new socket");
  connection.unwatchPrompt("w1:p1");
  assert.deepEqual(sockets[1].sent.at(-1), { type: "unwatch-prompt", paneId: "w1:p1" });
  connection.unwatchPrompt("w1:p1");
  assert.equal(sockets[1].sent.filter(message => message.type === "unwatch-prompt").length, 1);
  connection.watchPrompt("w1:p1");
  assert.deepEqual(sockets[1].sent.at(-1), { type: "watch-prompt", paneId: "w1:p1" }, "after an unwatch it can be watched again");
  connection.pause();
});

test("the socket's state is told as it changes, and Reconnect skips the wait and starts the backoff over", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  const states = [];
  connection.onConnectionState((state) => states.push(state));
  assert.equal(states.at(-1).state, "idle");
  connection.attach("w1:p1", { cols: 80, rows: 24 });
  assert.equal(states.at(-1).state, "connecting");
  assert.equal(states.at(-1).failed, false);
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  assert.equal(states.at(-1).state, "ready");
  for (let index = 0; index < 4; index += 1) {
    sockets.at(-1).close();
    assert.equal(states.at(-1).state, "waiting");
    assert.equal(states.at(-1).failed, true);
    connection.reconnectNow();
    assert.equal(states.at(-1).state, "connecting", "Reconnect connects at once");
    assert.equal(states.at(-1).failed, true, "still after a failure until a socket is ready");
  }
  assert.equal(sockets.length, 5);
  // A socket that never opens is given up for a fresh one.
  connection.reconnectNow();
  assert.equal(sockets.length, 6);
  sockets.at(-1).close();
  const waited = states.at(-1);
  assert.ok(waited.retryAt - Date.now() <= 250, "the backoff started over");
  connection.reconnectNow();
  sockets.at(-1).open();
  sockets.at(-1).receive({ type: "ready" });
  assert.deepEqual([states.at(-1).state, states.at(-1).failed], ["ready", false]);
  const before = sockets.length;
  connection.reconnectNow();
  assert.equal(sockets.length, before, "a live socket is left alone");
  sockets.at(-1).close(4001);
  assert.equal(states.at(-1).state, "signed-out");
  connection.pause();
  assert.equal(states.at(-1).state, "signed-out", "the page asking for a sign-in does not hide why");
});

test("a held socket opens with nothing attached or watched, so input can still be sent", async () => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
  }
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://localhost/api/terminal",
    credentials: () => ({ csrf: "write", launchToken: "launch" }), onOutput() {}, onDisconnect() {}, onAuthenticationRequired() {} });
  connection.watchStatuses(["w1:p1"]);
  assert.equal(sockets.length, 0, "nothing wanted, no socket");
  connection.hold();
  assert.equal(sockets.length, 1);
  sockets[0].open();
  sockets[0].receive({ type: "ready" });
  assert.deepEqual(sockets[0].sent.map((message) => message.type), ["auth", "watch-statuses"]);
  const sent = connection.send({ paneId: "w1:p1", text: "hi" });
  assert.equal(sockets[0].sent.at(-1).type, "input");
  sockets[0].receive({ type: "ack", id: sockets[0].sent.at(-1).id });
  await sent;
  connection.pause();
  connection.hold();
  assert.equal(sockets.length, 1, "a paused connection stays paused until resumed");
  connection.resume();
  assert.equal(sockets.length, 2, "and is held again once resumed");
  connection.pause();
});

// A socket over a link that died without closing: close() does nothing the page hears.
function deadLinkSockets() {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    dead = false;
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    open() { this.readyState = 1; this.onopen(); }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    close() { if (this.dead) return; this.readyState = 3; this.onclose?.({ code: 1006 }); }
  }
  return { sockets, Socket };
}
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readyUp = (socket, ready = { type: "ready", ping: true }) => { socket.open(); socket.receive(ready); };

test("no acknowledgement in time gives the socket up at once and opens a new one, without waiting for its close", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const disconnects = [];
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect: (error) => disconnects.push(error.message), onAuthenticationRequired() {}, ackTimeoutMs: 30 });
  const states = [];
  connection.onConnectionState((state) => states.push(state));
  connection.hold();
  readyUp(sockets[0]);
  sockets[0].dead = true;
  await assert.rejects(connection.send({ paneId: "w1:p1", text: "hello", submit: true }), /not confirmed/);
  assert.equal(sockets.length, 2, "a new socket at once");
  assert.equal(sockets[0].onmessage, null, "the old one is not heard from again");
  assert.deepEqual([states.at(-1).state, states.at(-1).failed], ["connecting", true], "said as a lost connection");
  assert.equal(disconnects.length, 1);
  connection.pause();
});

test("a page hidden on a dead link connects again at once when it is back", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {} });
  const states = [];
  connection.onConnectionState((state) => states.push(state));
  connection.hold();
  readyUp(sockets[0]);
  sockets[0].dead = true;
  connection.pause();
  assert.equal(states.at(-1).state, "paused");
  connection.resume();
  assert.equal(sockets.length, 2, "not held back by the old socket's close that never comes");
  assert.equal(states.at(-1).state, "connecting");
  connection.pause();
});

test("a socket that stops answering pings is replaced; one that answers is kept", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, pingIntervalMs: 20, pongTimeoutMs: 40 });
  connection.hold();
  readyUp(sockets[0]);
  // answered for a while
  const pings = () => sockets[0].sent.filter((message) => message.type === "ping");
  for (let round = 1; round <= 3; round += 1) {
    while (pings().length < round) await settle(2);
    sockets[0].receive({ type: "pong", id: pings().at(-1).id });
  }
  assert.equal(sockets.length, 1);
  sockets[0].dead = true;
  await settle(100);
  assert.equal(sockets.length, 2, "no pong: a new socket");
  connection.pause();
});

test("a server that does not say it answers pings is never asked", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, pingIntervalMs: 10, pongTimeoutMs: 10 });
  connection.hold();
  readyUp(sockets[0], { type: "ready" });
  await settle(50);
  assert.equal(sockets[0].sent.some((message) => message.type === "ping"), false);
  assert.equal(sockets.length, 1);
  connection.pause();
});

test("back from the background, an open socket is asked at once and replaced when it does not answer", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, pingIntervalMs: 60_000, resumePongTimeoutMs: 20 });
  connection.hold();
  readyUp(sockets[0]);
  // resumed without a pause in between (a page shown again before it was hidden long)
  connection.resume();
  assert.equal(sockets[0].sent.at(-1).type, "ping");
  sockets[0].dead = true;
  await settle(40);
  assert.equal(sockets.length, 2);
  connection.pause();
});

test("a message sent while the socket reconnects waits for it, and fails if it does not come back in time", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, sendQueueMs: 60 });
  connection.hold();
  const sent = connection.send({ paneId: "w1:p1", text: "early", submit: true });
  await settle(10);
  readyUp(sockets[0]);
  const input = sockets[0].sent.find((message) => message.type === "input");
  assert.equal(input.text, "early", "sent once the socket is ready");
  sockets[0].receive({ type: "ack", id: input.id });
  await sent;

  sockets[0].close();
  const late = connection.send({ paneId: "w1:p1", text: "late", submit: true });
  assert.equal(sockets.length, 2, "a socket is opened for it at once, not after the backoff");
  await assert.rejects(late, /reconnecting/);
  readyUp(sockets[1]);
  assert.equal(sockets[1].sent.some((message) => message.type === "input"), false, "one that gave up is not sent late");
  connection.pause();
});

test("a retry of a message that was not confirmed keeps its key; a new send of the same words gets its own", async () => {
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, ackTimeoutMs: 20 });
  connection.hold();
  readyUp(sockets[0]);
  sockets[0].dead = true;
  await assert.rejects(connection.send({ paneId: "w1:p1", text: "deploy", submit: true }));
  const first = sockets[0].sent.find((message) => message.type === "input");
  assert.match(first.key, /^[0-9a-f]{32}$/u, "a random key");
  readyUp(sockets[1]);
  const inputs = () => sockets[1].sent.filter((message) => message.type === "input");
  const fresh = connection.send({ paneId: "w1:p1", text: "deploy", submit: true });
  assert.notEqual(inputs().at(-1).key, first.key, "sent anew (typed again on purpose): a new message");
  sockets[1].receive({ type: "ack", id: inputs().at(-1).id });
  await fresh;
  const again = connection.send({ paneId: "w1:p1", text: "deploy", submit: true }, { again: true });
  assert.equal(inputs().at(-1).key, first.key, "a retry: the same key, so the server types it once");
  sockets[1].receive({ type: "ack", id: inputs().at(-1).id });
  await again;
  const after = connection.send({ paneId: "w1:p1", text: "deploy", submit: true }, { again: true });
  assert.notEqual(inputs().at(-1).key, first.key, "once confirmed, it is not known again");
  sockets[1].receive({ type: "ack", id: inputs().at(-1).id });
  await after;
  const keys = connection.send({ paneId: "w1:p1", keys: ["esc"] });
  assert.equal(sockets[1].sent.at(-1).key, undefined, "keys carry no key");
  sockets[1].receive({ type: "ack", id: sockets[1].sent.at(-1).id });
  await keys;
  connection.pause();
});

test("an unconfirmed message's key is kept only for a while", async () => {
  let clock = 0;
  const { sockets, Socket } = deadLinkSockets();
  const connection = terminalConnection({ WebSocketImpl: Socket, url: "ws://x", credentials: () => ({}), onOutput() {},
    onDisconnect() {}, onAuthenticationRequired() {}, ackTimeoutMs: 20, unconfirmedKeepMs: 1_000, now: () => clock });
  connection.hold();
  readyUp(sockets[0]);
  sockets[0].dead = true;
  await assert.rejects(connection.send({ paneId: "w1:p1", text: "deploy", submit: true }));
  const first = sockets[0].sent.find((message) => message.type === "input");
  readyUp(sockets[1]);
  clock = 1_001;
  void connection.send({ paneId: "w1:p1", text: "deploy", submit: true }, { again: true }).catch(() => {});
  assert.notEqual(sockets[1].sent.filter((message) => message.type === "input").at(-1).key, first.key);
  connection.pause();
});
