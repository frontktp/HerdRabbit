import { outputTextForUpdate } from "./ui-model.js?v=1.4.73";

const CONVERSATION_MESSAGES = new Set(["conversation-changed", "conversation-unavailable"]);
const PROMPT_MESSAGES = new Set(["prompt", "prompt-unavailable"]);
const ATTACH_MESSAGES = new Set(["pty-data", "input-ready", "attach-held", "attach-resumed", "pane-geometry",
  "attach-unavailable", "attach-error", "pty-exit", "pty-input-dropped"]);

// How often a live socket is asked whether it still answers, and how long an
// answer may take. A link that died without closing (a phone between networks)
// keeps its socket OPEN, and the browser only says so a minute later.
export const PING_INTERVAL_MS = 10_000;
export const PONG_TIMEOUT_MS = 5_000;
// Back from the background, the socket is asked once at once, and answers sooner.
export const RESUME_PONG_TIMEOUT_MS = 3_000;
// How long a message waits for a socket that is reconnecting before it fails.
export const SEND_QUEUE_MS = 5_000;
export const ACK_TIMEOUT_MS = 10_000;
// A message that may or may not have arrived (no acknowledgement came) keeps
// its key this long: sent again as a retry ({ again: true }) under it, the
// server delivers it once.
export const UNCONFIRMED_KEEP_MS = 120_000;

const DISCONNECTED = "Terminal disconnected. Unconfirmed input was not resent.";
const RECONNECTING = "Terminal is reconnecting. Try again when its screen returns.";
const UNCONFIRMED = "Input was not confirmed and may have arrived. Sending it again will not send it twice.";

export function terminalConnection({ credentials, onOutput, onDisconnect, onAuthenticationRequired,
  onStatus = () => {}, onStatusesReady = () => {}, onStatusesUnavailable = () => {},
  WebSocketImpl = WebSocket, url = new URL("/api/terminal", location.href.replace(/^http/, "ws")),
  pingIntervalMs = PING_INTERVAL_MS, pongTimeoutMs = PONG_TIMEOUT_MS, resumePongTimeoutMs = RESUME_PONG_TIMEOUT_MS,
  sendQueueMs = SEND_QUEUE_MS, ackTimeoutMs = ACK_TIMEOUT_MS, unconfirmedKeepMs = UNCONFIRMED_KEEP_MS,
  now = () => Date.now() }) {
  let socket = null;
  let ready = false;
  let wanted = null;
  let snapshot = null;
  let nextId = 0;
  let retry = null;
  let retryDelay = 250;
  let suspended = false;
  let statusIds = [];
  let statusKey = null;
  const pending = new Map();
  // Messages sent while the socket reconnects, sent once it is ready.
  const queued = [];
  // Messages whose delivery is unknown, by what they say: { key, until }.
  const unconfirmed = new Map();
  // The heartbeat: whether this server answers pings, the timer that sends
  // them, and the one waiting for an answer.
  let pings = false;
  let heartbeat = null;
  let pongTimer = null;
  let nextPing = 0;
  // The pane whose attached terminal this page shows, attached again after a reconnect.
  let attached = null;
  // Kept open with nothing attached or watched: a grid's cells have sockets of
  // their own, and the composer, the keys and the statuses still need this one.
  let held = false;
  const attachListeners = new Set();
  const reconnectListeners = new Set();
  // Whether the socket is live, for the strip that says why the terminal is not:
  // { state: "idle" | "connecting" | "ready" | "waiting" | "paused" | "signed-out",
  //   since, retryAt, failed }. `failed` from a socket closing until one is ready.
  let connectionState = { state: "idle", since: Date.now(), retryAt: null, failed: false };
  const stateListeners = new Set();
  function setConnectionState(state, extra = {}) {
    connectionState = { state, since: Date.now(), retryAt: null, failed: connectionState.failed, ...extra };
    for (const listener of stateListeners) listener(connectionState);
  }
  // Panes whose conversation this page watches (the Chat lens on screen), sent
  // again on every new socket, and who hears their changes.
  const conversations = new Set();
  const conversationListeners = new Set();
  // Panes whose prompt card this page hears of (the selected pane while it is
  // blocked), sent again on every new socket, and who hears the cards.
  const prompts = new Set();
  const promptListeners = new Set();
  // Attach traffic is best effort: a socket that is reconnecting drops it, and
  // the reconnect attaches again from a clean screen.
  function transmitIfReady(message) {
    if (!ready || socket?.readyState !== WebSocketImpl.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }
  // What a message says, to know it again when it is sent again.
  function fingerprint(message) {
    return JSON.stringify([message.paneId, message.text, message.submit === true]);
  }
  // A message with text gets a random key, for the server to deliver it once.
  // A retry of one whose delivery is still unknown keeps that one's key; any
  // other send is a new message, the same words or not.
  function keyFor(message, again) {
    if (typeof message.text !== "string") return undefined;
    const known = again ? unconfirmed.get(fingerprint(message)) : null;
    if (known && known.until > now()) return known.key;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  function markUnconfirmed(message) {
    if (!message?.key) return;
    for (const [print, item] of unconfirmed) if (item.until <= now()) unconfirmed.delete(print);
    unconfirmed.set(fingerprint(message), { key: message.key, until: now() + unconfirmedKeepMs });
  }
  function rejectPending(error) {
    for (const item of pending.values()) { clearTimeout(item.timer); markUnconfirmed(item.message); item.reject(error); }
    pending.clear();
  }
  function stopHeartbeat() {
    clearInterval(heartbeat);
    heartbeat = null;
    clearTimeout(pongTimer);
    pongTimer = null;
  }
  // Asks the socket to answer; no answer in time is a dead link.
  function probe(timeoutMs = pongTimeoutMs) {
    if (!pings || !ready || pongTimer || socket?.readyState !== WebSocketImpl.OPEN) return;
    nextPing += 1;
    socket.send(JSON.stringify({ type: "ping", id: nextPing }));
    pongTimer = setTimeout(() => {
      pongTimer = null;
      startOver();
    }, timeoutMs);
  }
  // Lets the socket go at once, its handlers with it: a dead link's close
  // event may come a minute late, and a new socket is not opened until then.
  function dropSocket() {
    const stale = socket;
    stopHeartbeat();
    if (!stale) return;
    socket = null;
    ready = false;
    snapshot = null;
    statusKey = null;
    stale.onopen = null;
    stale.onclose = null;
    stale.onmessage = null;
    try { stale.close(); } catch {}
    rejectPending(new Error(DISCONNECTED));
  }
  // A socket that stopped answering: a new one now, said as a lost connection.
  function startOver() {
    dropSocket();
    clearTimeout(retry);
    retry = null;
    retryDelay = 250;
    onDisconnect(new Error(DISCONNECTED));
    if (suspended) return;
    setConnectionState("connecting", { failed: true });
    connect();
  }
  // Sends one message and waits for its acknowledgement.
  function dispatch(message, waitForAck) {
    const id = ++nextId;
    try { transmit({ ...message, id }); }
    catch (error) { return Promise.reject(error); }
    const acknowledged = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const item = pending.get(id);
        pending.delete(id);
        markUnconfirmed(item?.message);
        reject(new Error(UNCONFIRMED));
        startOver();
      }, ackTimeoutMs);
      pending.set(id, { resolve, reject, timer, message });
    });
    if (waitForAck) return acknowledged;
    acknowledged.catch(() => {});
    return Promise.resolve();
  }
  function sendQueued() {
    while (queued.length && ready) {
      const item = queued.shift();
      clearTimeout(item.timer);
      dispatch(item.message, item.waitForAck).then(item.resolve, item.reject);
    }
  }
  function rejectQueued(error) {
    for (const item of queued.splice(0)) { clearTimeout(item.timer); item.reject(error); }
  }
  function transmit(message) {
    if (!ready || socket?.readyState !== WebSocketImpl.OPEN) throw new Error(RECONNECTING);
    if (socket.bufferedAmount > 256 * 1024) throw new Error("Terminal connection is too slow. Input stopped.");
    socket.send(JSON.stringify(message));
  }
  function connect() {
    if (suspended || socket || (!wanted && !attached && !held && conversations.size === 0 && prompts.size === 0 && queued.length === 0)) return;
    const current = new WebSocketImpl(url);
    socket = current;
    setConnectionState("connecting");
    current.onopen = () => current.send(JSON.stringify({ type: "auth", ...credentials() }));
    current.onmessage = ({ data }) => {
      if (socket !== current) return;
      try {
        const message = JSON.parse(data);
        if (message.type === "ready") {
          ready = true;
          retryDelay = 250;
          snapshot = null;
          // A server that answers pings says so; an older one is not asked.
          pings = message.ping === true;
          stopHeartbeat();
          if (pings) heartbeat = setInterval(() => probe(), pingIntervalMs);
          setConnectionState("ready", { failed: false });
          if (wanted) transmit({ type: "watch", ...wanted });
          statusKey = JSON.stringify(statusIds);
          transmit({ type: "watch-statuses", paneIds: statusIds });
          for (const paneId of conversations) transmit({ type: "watch-conversation", paneId });
          for (const paneId of prompts) transmit({ type: "watch-prompt", paneId });
          for (const listener of reconnectListeners) listener();
          sendQueued();
        } else if (message.type === "pong") {
          clearTimeout(pongTimer);
          pongTimer = null;
        } else if (ATTACH_MESSAGES.has(message.type)) {
          for (const listener of attachListeners) listener(message);
        } else if (CONVERSATION_MESSAGES.has(message.type)) {
          if (conversations.has(message.pane_id)) for (const listener of conversationListeners) listener(message);
        } else if (PROMPT_MESSAGES.has(message.type)) {
          if (prompts.has(message.pane_id)) for (const listener of promptListeners) listener(message);
        } else if (message.type === "status" && statusIds.includes(message.pane_id)) {
          onStatus(message);
        } else if (message.type === "statuses-ready") {
          onStatusesReady();
        } else if (message.type === "statuses-unavailable") {
          statusKey = null; // Retry from the next HTTP list refresh.
          onStatusesUnavailable();
        } else if (message.type === "output" && message.paneId === wanted?.paneId && message.requestedLines === wanted.lines) {
          const output = outputTextForUpdate(snapshot?.output ?? null, message);
          if (output === null) throw new Error("Terminal stream lost synchronization");
          snapshot = { ...message, update: "replace", output };
          onOutput(snapshot);
        } else if (message.type === "ack") {
          const item = pending.get(message.id);
          if (item) {
            clearTimeout(item.timer);
            pending.delete(message.id);
            // Confirmed: the same words sent later are a new message.
            const print = item.message?.key ? fingerprint(item.message) : null;
            if (print && unconfirmed.get(print)?.key === item.message.key) unconfirmed.delete(print);
            item.resolve(message);
          }
        } else if (message.type === "error") {
          throw new Error(message.message || "Terminal connection failed");
        }
      } catch (error) {
        rejectPending(error);
        onDisconnect(error);
        current.close();
      }
    };
    current.onerror = () => {}; // close reports the failure once.
    current.onclose = event => {
      if (socket !== current) return;
      socket = null;
      ready = false;
      snapshot = null;
      statusKey = null;
      stopHeartbeat();
      const error = new Error(DISCONNECTED);
      rejectPending(error);
      if (event.code === 4001) {
        suspended = true;
        rejectQueued(new Error("Sign in again to send."));
        setConnectionState("signed-out", { failed: true });
        onAuthenticationRequired();
        return;
      }
      if (!suspended) {
        onDisconnect(error);
        clearTimeout(retry);
        retry = setTimeout(connect, retryDelay);
        setConnectionState("waiting", { failed: true, retryAt: Date.now() + retryDelay });
        retryDelay = Math.min(retryDelay * 2, 5000);
      }
    };
  }
  return {
    onAttach(listener) { attachListeners.add(listener); },
    onReconnect(listener) { reconnectListeners.add(listener); },
    // Hears each change of the socket's state (see setConnectionState), and the current one now.
    onConnectionState(listener) { stateListeners.add(listener); listener(connectionState); },
    get connectionState() { return connectionState; },
    // Reconnect pressed: the wait is skipped and the backoff starts over. A
    // socket still opening is dropped for a fresh one, as it may never open.
    reconnectNow() {
      if (ready && socket?.readyState === WebSocketImpl.OPEN) return;
      clearTimeout(retry);
      retry = null;
      retryDelay = 250;
      suspended = false;
      dropSocket();
      connect();
    },
    onConversation(listener) { conversationListeners.add(listener); },
    // Hears when the pane's transcript (Claude's or Codex's) changes, until unwatched.
    watchConversation(paneId) {
      if (conversations.has(paneId)) return;
      conversations.add(paneId);
      transmitIfReady({ type: "watch-conversation", paneId });
      connect();
    },
    unwatchConversation(paneId) {
      if (!conversations.delete(paneId)) return;
      transmitIfReady({ type: "unwatch-conversation", paneId });
    },
    onPrompt(listener) { promptListeners.add(listener); },
    // Hears the pane's prompt card ({ type: "prompt", pane_id, card }) until unwatched.
    watchPrompt(paneId) {
      if (prompts.has(paneId)) return;
      prompts.add(paneId);
      transmitIfReady({ type: "watch-prompt", paneId });
      connect();
    },
    unwatchPrompt(paneId) {
      if (!prompts.delete(paneId)) return;
      transmitIfReady({ type: "unwatch-prompt", paneId });
    },
    // `keepSize`: this attach only watches the pane's grid and never sets it.
    attach(paneId, { cols, rows, keepSize = false }) {
      attached = paneId;
      suspended = false;
      transmitIfReady({ type: "attach", paneId, cols, rows, ...(keepSize ? { keepSize: true } : {}) });
      connect();
    },
    detach(paneId) {
      if (attached === paneId) attached = null;
      transmitIfReady({ type: "detach", paneId });
    },
    // Opens the socket, and keeps it open, though nothing is attached or watched.
    hold() {
      held = true;
      if (!suspended) connect();
    },
    // Connects again after pause(), keeping what was wanted. A socket that is
    // not open is given up for a new one at once; an open one is asked to answer.
    resume() {
      suspended = false;
      if (socket && socket.readyState !== WebSocketImpl.OPEN) dropSocket();
      if (socket) probe(resumePongTimeoutMs);
      else connect();
    },
    // False when the socket is reconnecting and the typing went nowhere.
    ptyInput(paneId, data) { return transmitIfReady({ type: "pty-input", paneId, data }); },
    resize(paneId, cols, rows) { transmitIfReady({ type: "resize", paneId, cols, rows }); },
    acknowledge(paneId, streamId, offset) { transmitIfReady({ type: "pty-ack", paneId, streamId, offset }); },
    takeOver(paneId) { transmitIfReady({ type: "take-over", paneId }); },
    // The screen-text stream stops while the pane shows its attached terminal.
    unwatch() {
      if (!wanted) return;
      wanted = null;
      snapshot = null;
      transmitIfReady({ type: "unwatch" });
    },
    watchStatuses(paneIds) {
      statusIds = [...new Set(paneIds)].sort();
      const key = JSON.stringify(statusIds);
      if (ready && key !== statusKey) {
        statusKey = key;
        transmit({ type: "watch-statuses", paneIds: statusIds });
      }
    },
    select(paneId, lines) {
      const changed = wanted?.paneId !== paneId || wanted?.lines !== lines;
      wanted = { paneId, lines };
      suspended = false;
      if (changed) { snapshot = null; if (ready) transmit({ type: "watch", ...wanted }); }
      connect();
    },
    latest(paneId, lines) { return snapshot?.paneId === paneId && snapshot.requestedLines === lines ? snapshot : null; },
    // Sent now, or, while the socket reconnects, once it is ready if that is
    // within sendQueueMs. A message with text carries a key the server
    // delivers once; `again` says this is the same message sent again after
    // no acknowledgement came, so it is not typed twice.
    send(item, { waitForAck = true, again = false } = {}) {
      const message = { type: "input", ...item };
      const key = keyFor(message, again);
      if (key) message.key = key;
      if (ready && socket?.readyState === WebSocketImpl.OPEN) return dispatch(message, waitForAck);
      if (suspended) return Promise.reject(new Error(connectionState.state === "signed-out" ? "Sign in again to send." : RECONNECTING));
      return new Promise((resolve, reject) => {
        const entry = { message, waitForAck, resolve, reject, timer: null };
        entry.timer = setTimeout(() => {
          const at = queued.indexOf(entry);
          if (at >= 0) queued.splice(at, 1);
          reject(new Error(RECONNECTING));
        }, sendQueueMs);
        queued.push(entry);
        // No socket on its way (a backoff wait): one is opened now.
        if (!socket) {
          clearTimeout(retry);
          retry = null;
          connect();
        }
      });
    },
    pause() {
      suspended = true;
      clearTimeout(retry);
      dropSocket();
      // A sign-in that ran out stays said while the page asks for a new one.
      if (connectionState.state !== "signed-out") setConnectionState("paused", { failed: false });
    },
  };
}
