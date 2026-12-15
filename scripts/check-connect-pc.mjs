// Browser check of Connect PC: this machine's row menu in the sidebar opens
// the dialog (there is no + menu), the tailnet's PCs
// are listed with why each can or cannot be connected, Test connection then
// Save puts the PC in the sidebar with its workspaces, and its row menu renames,
// shows Details (app version and connection protocol beside this PC's) and
// disconnects. A PC on another protocol stays offline with both versions and
// offers Find new address. A connected PC's pane attaches for real (the PC
// runs the attach, a fake pty here, and this page types into it), its Claude
// pane's Chat shows the conversation that PC read from its own transcript (a
// temporary one here), and its tabs still drag. Everything runs in this
// process: a page, and a second HerdRabbit's Connect PC port on loopback, each
// with a fake herdr. CONNECT_PC_SCREENSHOTS=<folder> keeps pictures.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectDir } from "../src/conversation/claude.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { linkAttachSockets, routedSpawner } from "../src/link-attach.mjs";
import { linkRoutes } from "../src/link-server.mjs";
import { MultiServerClient } from "../src/multi-server-client.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { PeerIdentity } from "../src/peer-identity.mjs";
import { createPeerServer } from "../src/peer-server.mjs";
import { ServerProfiles } from "../src/server-profiles.mjs";
// The release this PC reports, whatever package.json says.
const HUB_VERSION = "1.2.47";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const SESSION = "hs_ZGVmYXVsdA";
const CLAUDE_SESSION = "0b7d5d2a-5c1e-4c55-9f0c-2b6f1f4a9c11";
const id = (value) => `${SESSION}~${value}`;
const scoped = { herdr_session_id: SESSION };

// A machine's own Herdr, already scoped by session the way the bridge client
// reports it.
function machine(label, tabs) {
  const calls = [];
  const state = {
    herdr_sessions: [{ session_id: SESSION, name: "default", running: true, available: true, default: true }],
    workspaces: [{ workspace_id: id("w1"), label, ...scoped }],
    tabs: tabs.map((tab, index) => ({ tab_id: id(`w1:t${index + 1}`), workspace_id: id("w1"), label: tab.label, ...scoped })),
    panes: tabs.map((tab, index) => ({
      pane_id: id(`w1:p${index + 1}`), tab_id: id(`w1:t${index + 1}`), workspace_id: id("w1"), cwd: "/work/desk", ...scoped,
      ...(tab.agent ? { agent: tab.agent, agent_session: { agent: tab.agent, kind: "id", value: CLAUDE_SESSION } } : {}),
    })),
    agents: [],
  };
  return {
    calls,
    async snapshot() { return structuredClone(state); },
    async readPane() { return `${label} mirrored screen\n$ `; },
    async terminalTarget(paneId) {
      const terminalId = `term_${paneId.replace(/\W/gu, "_")}`;
      return { command: "herdr", args: ["terminal", "attach", terminalId], env: {}, terminalId, cols: 100, rows: 30 };
    },
    async sendText(...args) { calls.push(["sendText", ...args]); },
    async sendKeys(...args) { calls.push(["sendKeys", ...args]); },
    // Its split tabs, laid out by this machine: a new pane joins its tab, side by side.
    async splitPane(paneId, direction) {
      calls.push(["splitPane", paneId, direction]);
      const pane = state.panes.find((item) => item.pane_id === paneId);
      const made = { ...pane, pane_id: id(`w1:p${state.panes.length + 1}`), agent: undefined, agent_session: undefined };
      state.panes.push(made);
      return { pane_id: made.pane_id };
    },
    async paneLayout(paneId) {
      calls.push(["paneLayout", paneId]);
      const tabId = state.panes.find((item) => item.pane_id === paneId)?.tab_id;
      const panes = state.panes.filter((item) => item.tab_id === tabId);
      const width = Math.floor(100 / panes.length);
      return { layout: { tab_id: tabId, focused_pane_id: paneId, zoomed: false, area: { x: 0, y: 0, width: 100, height: 30 },
        panes: panes.map((item, index) => ({ pane_id: item.pane_id, x: index * width, y: 0, width, height: 30 })) } };
    },
    async moveTab(tabId, insertIndex) {
      calls.push(["moveTab", tabId, insertIndex]);
      const tab = state.tabs.find((item) => item.tab_id === tabId);
      const rest = state.tabs.filter((item) => item !== tab);
      rest.splice(insertIndex > rest.indexOf(tab) ? insertIndex - 1 : insertIndex, 0, tab);
      state.tabs = rest;
    },
  };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

// Each PC's Claude transcripts live in a folder of this check's own.
const directory = await mkdtemp(join(tmpdir(), "herdrabbit-connect-pc-check-"));
const deskClaude = join(directory, "desk-claude");
const deskProject = join(deskClaude, "projects", claudeProjectDir("/work/desk"));
await mkdir(deskProject, { recursive: true });
await writeFile(join(deskProject, `${CLAUDE_SESSION}.jsonl`), [
  { type: "user", message: { role: "user", content: "What runs on desk?" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Desk answered from its own transcript." }] } },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

// The PC being connected to, on the same app protocol but another release.
// Its attaches run on a fake pty that greets and keeps what is typed.
const desk = machine("Desk work", [{ label: "Agent", agent: "claude" }, { label: "Logs" }]);
const deskTyped = [];
const deskAttach = linkAttachSockets({
  terminalTarget: (paneId) => desk.terminalTarget(paneId),
  spawnPty: (options) => {
    setTimeout(() => options.onData("\x1b[H\x1b[2JDesk work attached\r\n$ "), 10);
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    return { exited, write(data) { deskTyped.push(data); }, resize() {}, pause() {}, resume() {}, kill() { resolveExit(); } };
  },
  log: () => {},
});
const deskServer = createPeerServer({
  peer: new PeerIdentity({ addresses: ["127.0.0.1"] }),
  link: linkRoutes({
    client: desk, attach: deskAttach, version: "9.9.9", serverName: "desk",
    // desk reads its own transcripts; this page only relays them
    conversations: new ConversationService({
      herdr: desk, localStore: localTranscriptStore({ configDir: deskClaude, codexHome: join(directory, "desk-codex") }),
    }),
  }),
  attach: deskAttach,
  logger: { error() {} },
});
const deskAddress = await listen(deskServer);
// A PC on another link protocol.
const olderRoutes = linkRoutes({ client: machine("Old work", [{ label: "shell" }]), version: "0.9.0", serverName: "old" });
const olderServer = createPeerServer({
  peer: new PeerIdentity({ addresses: ["127.0.0.1"] }),
  link: async (request, response, url, method) => {
    const end = response.end.bind(response);
    response.end = (body, ...rest) => {
      if (typeof body === "string") {
        body = body.replace(/"link_protocol":\d+/u, '"link_protocol":99');
        response.setHeader("Content-Length", Buffer.byteLength(body));
      }
      return end(body, ...rest);
    };
    return olderRoutes(request, response, url, method);
  },
  logger: { error() {} },
});
const olderAddress = await listen(olderServer);

const profiles = await ServerProfiles.load(join(directory, "servers.json"));
const laptop = machine("Laptop work", [{ label: "shell" }]);
const herdr = new MultiServerClient({ local: laptop, profiles, hubVersion: HUB_VERSION, machineName: (profile) => profile.id === "local" ? "laptop" : null });
const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId, timeoutMs) => {
    // The connected PC's pane attaches there, over its Connect PC port.
    if (paneId.includes("!")) return herdr.terminalTarget(paneId, timeoutMs);
    return { command: "herdr", args: ["terminal", "attach", "term_1"], env: {}, terminalId: "term_1" };
  },
  spawnPty: routedSpawner((options) => {
    setTimeout(() => options.onData("\x1b[H\x1b[2Jlaptop attached\r\n$ "), 10);
    return { write() {}, resize() {}, pause() {}, resume() {}, kill() {} };
  }),
});
const discover = async (known) => ({
  available: true,
  self: { name: "laptop", address: "100.64.0.1" },
  candidates: [
    { name: "desk", address: deskAddress, state: known.includes(deskAddress) ? "added" : "ready", version: "9.9.9" },
    { name: "old", address: olderAddress, state: "incompatible", version: "0.9.0", reason: "old runs HerdRabbit 0.9.0 with connection protocol 99" },
    { name: "strict", address: "http://100.64.0.5:38788", state: "refused", reason: "does not allow this PC" },
    { name: "phone", address: "http://100.64.0.6:38788", state: "offline", reason: "offline" },
  ],
});
const { server } = createHerdrHttpServer({
  herdr, attachments, profiles, discover,
  conversations: new ConversationService({
    herdr, localStore: localTranscriptStore({ configDir: join(directory, "laptop-claude"), codexHome: join(directory, "laptop-codex") }),
  }),
  connectPc: { address: "http://100.64.0.1:38788", allowed: 1 },
  logger: { info() {}, error() {} },
});
const url = await listen(server);
const shots = process.env.CONNECT_PC_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });

const heading = (name) => `.server-heading:has(strong:text-is("${name}"))`;
async function details(page, name) {
  await page.locator(`${heading(name)} .server-action-menu summary`).click();
  await page.getByRole("menuitem", { name: "Details" }).click();
  const rows = await page.evaluate(() => {
    const list = document.querySelector("#server-details");
    return Object.fromEntries([...list.querySelectorAll("dt")].map((term) => [term.textContent, term.nextElementSibling.textContent]));
  });
  await page.locator("#server-details-close").click();
  return rows;
}

// --disable-webgl: the terminal draws with the DOM renderer, whose rows this
// check reads as text (WebGL draws them on a canvas; check-terminal-webgl.mjs
// covers that renderer).
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-webgl"] });
try {
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(url);
  await page.locator(heading("Local")).waitFor();

  // This PC's Details says where its own Connect PC port is.
  const here = await details(page, "Local");
  assert.equal(here.Kind, "This PC");
  assert.equal(here["Connection protocol"], "1");
  assert.equal(here["Connect PC port"], "http://100.64.0.1:38788 (1 allowed)");

  // There is no + menu; Connect PC is on this machine's row.
  assert.equal(await page.locator("#add-menu").count(), 0, "the + menu is still there");
  // This machine's ⋯ → Connect PC… lists the tailnet, with a reason for what cannot be added.
  await page.locator(`${heading("Local")} .server-action-menu summary`).click();
  await page.getByRole("menuitem", { name: "Connect PC…" }).click();
  await page.locator(".server-candidate.is-ready").waitFor();
  const rows = await page.evaluate(() => [...document.querySelectorAll(".server-candidate")].map((row) => ({
    name: row.querySelector("strong").textContent, state: row.querySelector(".server-candidate-state").textContent, disabled: row.disabled,
  })));
  assert.deepEqual(rows, [
    { name: "desk", state: "Ready", disabled: false },
    { name: "strict", state: "Does not allow this PC", disabled: true },
    { name: "old", state: "Other protocol", disabled: true },
  ]);
  assert.match(await page.locator("#server-rest").textContent(), /1 other PC/u);
  assert.equal(await page.locator('#server-form button[type="submit"]').isDisabled(), true, "Save waits for a test");
  await page.locator('.server-candidate:has(strong:text-is("desk"))').click();
  await page.locator("#server-test").click();
  await page.waitForFunction(() => /Connected to HerdRabbit 9\.9\.9/u.test(document.querySelector("#server-feedback").textContent));
  if (shots) await page.screenshot({ path: join(shots, "connect-pc-dialog.png") });
  await page.locator('#server-form button[type="submit"]').click();
  await page.waitForFunction(() => /Saved/u.test(document.querySelector("#server-feedback").textContent));

  // A typed address goes through the same test: the old PC answers on another protocol.
  await page.locator("#server-manual summary").click();
  await page.locator("#server-manual-address").fill(olderAddress);
  await page.locator("#server-name").fill("old");
  await page.locator("#server-test").click();
  await page.waitForFunction(() => document.querySelector("#server-feedback").dataset.error === "true");
  const refused = await page.locator("#server-feedback").textContent();
  assert.match(refused, /0\.9\.0 with connection protocol 99/u);
  assert.ok(refused.includes(`HerdRabbit ${HUB_VERSION}, protocol 1`), refused);
  await page.locator("#server-close").click();

  // desk's sessions sit under its own row, on a different release.
  await page.locator(heading("desk")).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll(".server-heading")].some((row) =>
    row.textContent.includes("desk") && row.classList.contains("is-online")));
  const deskInfo = await details(page, "desk");
  assert.equal(deskInfo.Kind, "Connect PC");
  assert.equal(deskInfo.HerdRabbit, `9.9.9 (this PC: ${HUB_VERSION})`);
  assert.equal(deskInfo["Connection protocol"], "1");
  assert.equal(deskInfo.Address, deskAddress);

  // Its pane is attached, not mirrored: desk's own attach draws it and typing
  // reaches it.
  const deskPane = `${(await profiles.list())[0].id}!${id("w1:p1")}`;
  await page.locator(`.pane-button[data-pane-id="${deskPane}"]`).click();
  await page.waitForFunction(() => document.querySelector("#terminal-xterm .xterm-rows")?.textContent.includes("Desk work attached"));
  assert.equal(await page.evaluate(() => document.querySelector("#terminal-xterm .xterm-rows").textContent.includes("mirrored screen")), false);
  await page.waitForFunction(() => document.querySelector("#terminal-find-open")?.getAttribute("aria-disabled") === "false");
  await page.locator("#terminal-xterm").click();
  await page.keyboard.type("pwd");
  for (let attempt = 0; attempt < 30 && !deskTyped.join("").includes("pwd"); attempt += 1) await page.waitForTimeout(100);
  assert.ok(deskTyped.join("").includes("pwd"), `typing reached desk: ${JSON.stringify(deskTyped)}`);
  if (shots) await page.screenshot({ path: join(shots, "connect-pc-attached.png") });

  // Its Claude pane has a Chat like a pane here: desk read the turn from its
  // own transcript, and this page shows it.
  await page.waitForFunction(() => document.querySelector("#lens-chat")?.getAttribute("aria-disabled") === "false");
  await page.locator("#lens-chat").click();
  await page.waitForFunction((paneId) => document.querySelector(`.chat-pane[data-pane-id="${CSS.escape(paneId)}"]`)
    ?.textContent.includes("Desk answered from its own transcript."), deskPane);
  assert.ok(await page.locator(".chat-turn-user").filter({ hasText: "What runs on desk?" }).count() > 0);
  if (shots) await page.screenshot({ path: join(shots, "connect-pc-chat.png") });
  await page.locator("#lens-terminal").click();

  // Its sessions drag, and the move happens on desk.
  const second = await page.locator(`.tab-group:has(.pane-button[data-pane-id="${deskPane.replace("w1:p1", "w1:p2")}"])`).boundingBox();
  const first = await page.locator(`.tab-group:has(.pane-button[data-pane-id="${deskPane}"])`).boundingBox();
  await page.mouse.move(second.x + 40, second.y + second.height / 2);
  await page.mouse.down();
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(second.x + 40, second.y + second.height / 2 + ((first.y + 3 - (second.y + second.height / 2)) * step) / 12);
  }
  await page.waitForTimeout(80);
  await page.mouse.up();
  await page.waitForFunction(() => true);
  for (let attempt = 0; attempt < 30 && !desk.calls.some(([name]) => name === "moveTab"); attempt += 1) await page.waitForTimeout(100);
  assert.deepEqual(desk.calls.find(([name]) => name === "moveTab"), ["moveTab", id("w1:t2"), 0]);

  // Its split tab is laid out there, as one here is: a grid of its panes, and
  // a cell's Split down splits on desk, under desk's own ids.
  const logsPane = deskPane.replace("w1:p1", "w1:p2");
  await herdr.splitPane(logsPane, "right");
  const logsTab = `${deskPane.split("!")[0]}!${id("w1:t2")}`;
  await page.locator(`.split-session-button[data-tab-id="${logsTab}"]`).waitFor();
  await page.locator(`.split-session-button[data-tab-id="${logsTab}"]`).click();
  await page.waitForFunction(() => document.querySelectorAll(".pane-grid:not([hidden]) .pane-grid-cell").length === 2);
  const cellOf = `.pane-grid-cell[data-pane-id="${logsPane}"]`;
  await page.locator(`${cellOf} .pane-grid-menu > summary`).click();
  await page.locator(`${cellOf} [data-action="split-down"]`).click();
  for (let attempt = 0; attempt < 30 && desk.calls.filter(([name]) => name === "splitPane").length < 2; attempt += 1) await page.waitForTimeout(100);
  assert.deepEqual(desk.calls.filter(([name]) => name === "splitPane"), [["splitPane", id("w1:p2"), "right"], ["splitPane", id("w1:p2"), "down"]]);
  assert.ok(desk.calls.some(([name, paneId]) => name === "paneLayout" && paneId.startsWith(SESSION)), "the layout is asked of desk");
  await page.waitForFunction(() => document.querySelectorAll(".pane-grid:not([hidden]) .pane-grid-cell").length === 3);
  if (shots) await page.screenshot({ path: join(shots, "connect-pc-grid.png") });

  // Rename, then a PC on another protocol: offline, both versions, Find new address.
  await page.locator(`${heading("desk")} .server-action-menu summary`).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.locator(".server-heading input").fill("desk tower");
  await page.keyboard.press("Enter");
  await page.locator(heading("desk tower")).waitFor();
  assert.equal((await profiles.list())[0].name, "desk tower");

  await profiles.save({ name: "old", address: olderAddress });
  await page.locator(heading("old")).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll(".server-heading")].some((row) =>
    row.textContent.includes("old") && row.textContent.includes("Offline")));
  const oldInfo = await details(page, "old");
  assert.equal(oldInfo.HerdRabbit, `0.9.0 (this PC: ${HUB_VERSION})`);
  assert.equal(oldInfo["Connection protocol"], "99 (this PC: 1)");
  assert.match(oldInfo.Status, /protocol 99.*protocol 1/u);
  await page.locator(`${heading("old")} .server-action-menu summary`).click();
  assert.equal(await page.getByRole("menuitem", { name: "Find new address" }).count(), 1);
  await page.getByRole("menuitem", { name: "Disconnect" }).click();
  await page.locator(heading("old")).waitFor({ state: "detached" });
  assert.deepEqual((await profiles.list()).map((profile) => profile.name), ["desk tower"]);
  if (shots) await page.screenshot({ path: join(shots, "connect-pc-sidebar.png") });

  assert.deepEqual(errors, []);
  console.log("Connect PC (dialog, test and save, typed address, Details, attach, chat, drag, split grid, rename, other protocol, disconnect): passed");
} finally {
  await browser.close();
  herdr.stopped = true;
  attachments.close();
  deskAttach.close();
  for (const each of [server, deskServer, olderServer]) {
    each.closeAllConnections();
    await new Promise((resolve) => each.close(resolve));
  }
  await rm(directory, { recursive: true, force: true });
}
