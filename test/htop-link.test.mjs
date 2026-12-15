// The htop lens for a PC added with Connect PC: that PC (B) marks its own
// htop panes in the snapshot it serves, and this PC (A) reads the pane's
// screen through B's Connect PC port (/api/link/panes/:id/output), as its
// terminal text is read. Both run here on loopback, B with a fake Herdr.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { linkRoutes } from "../src/link-server.mjs";
import { normalizeLinkSnapshot } from "../src/link-protocol.mjs";
import { MultiServerClient } from "../src/multi-server-client.mjs";
import { AttachedClaudePanes } from "../src/pane-attach.mjs";
import { PeerIdentity } from "../src/peer-identity.mjs";
import { createPeerServer } from "../src/peer-server.mjs";
import { lensAgent } from "../public/lens-preference.js";
import { parseHtopScreen } from "../public/htop/htop-model.js";

const VERSION = "1.4.72";
const PANE = "hs_ZGVmYXVsdA~w1:p1";
const SHELL_PANE = "hs_ZGVmYXVsdA~w1:p2";
const LINKED = `link_1!${PANE}`;
const SCREEN = await readFile(new URL("./fixtures/htop/default-wide.ansi", import.meta.url), "utf8");

async function listen(context, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

// B: a Herdr whose snapshot is marked as HerdrClient marks it (AttachedClaudePanes),
// and whose pane read answers an htop screen. `asked` are the link routes A called.
async function startDesk(context) {
  const reads = [];
  const asked = [];
  const attached = new AttachedClaudePanes({ configDir: "/nowhere" });
  const herdr = {
    async snapshot() {
      const snapshot = {
        herdr_sessions: [{ session_id: "hs_ZGVmYXVsdA", name: "default", running: true, available: true }],
        workspaces: [{ workspace_id: "hs_ZGVmYXVsdA~w1", label: "ops", herdr_session_id: "hs_ZGVmYXVsdA" }],
        tabs: [], agents: [],
        panes: [PANE, SHELL_PANE].map((id) => ({ pane_id: id, terminal_id: `t-${id}`, workspace_id: "hs_ZGVmYXVsdA~w1" })),
      };
      return attached.enrich(snapshot, this);
    },
    async paneProcessInfo(id) {
      return { process_info: { foreground_processes: [id === PANE ? { pid: 9, argv: ["/usr/bin/htop"] } : { pid: 8, argv: ["bash"] }] } };
    },
    async readPane(id, options) { reads.push([id, options]); return id === PANE ? SCREEN : "$ "; },
  };
  const routes = linkRoutes({ client: herdr, version: VERSION, serverName: "desk" });
  const server = createPeerServer({
    peer: new PeerIdentity({ addresses: ["127.0.0.1"] }),
    link: (request, response, url, method) => { asked.push(url.pathname); return routes(request, response, url, method); },
    logger: { error() {} },
  });
  // the first look at a pane's process answers on a later snapshot
  await herdr.snapshot();
  return { address: await listen(context, server), reads, asked };
}

// A: the page's server, with B connected.
async function startHub(context, deskAddress) {
  const local = { async snapshot() { return { herdr_sessions: [], workspaces: [], tabs: [], panes: [], agents: [] }; } };
  const herdr = new MultiServerClient({
    local, hubVersion: VERSION,
    profiles: { list: () => [{ id: "link_1", name: "desk", address: deskAddress }] },
  });
  context.after(() => { herdr.stopped = true; herdr.close(); });
  herdr.syncEntries();
  await herdr.refresh(herdr.entries.get("link_1"));
  const app = createHerdrHttpServer({ herdr, csrfToken: "csrf", logger: { error() {}, info() {} } });
  return { herdr, origin: await listen(context, app.server) };
}

test("a connected PC's snapshot keeps its htop mark through the link", () => {
  const snapshot = normalizeLinkSnapshot({
    panes: [{ pane_id: PANE, htop: true, server_id: "local", server_name: "desk" }, { pane_id: SHELL_PANE }],
  });
  assert.deepEqual(snapshot.panes, [{ pane_id: PANE, htop: true }, { pane_id: SHELL_PANE }]);
});

test("A sees B's htop pane as htop and reads its screen through B's link output route", async (context) => {
  const desk = await startDesk(context);
  const { herdr, origin } = await startHub(context, desk.address);
  const snapshot = await herdr.snapshot();
  const linked = snapshot.panes.find((pane) => pane.pane_id === LINKED);
  assert.equal(linked?.htop, true, "the mark B made reaches A's snapshot");
  assert.equal(snapshot.panes.find((pane) => pane.pane_id === `link_1!${SHELL_PANE}`)?.htop, undefined);
  // the page's Chat lens offers htop for it
  assert.equal(lensAgent(linked, null), "htop");

  // what the htop view asks for, and how it reaches B
  const response = await fetch(`${origin}/api/panes/${encodeURIComponent(LINKED)}/output?lines=200`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(desk.asked.includes(`/api/link/panes/${encodeURIComponent(PANE)}/output`), desk.asked.join(", "));
  assert.equal(desk.reads.at(-1)[0], PANE, "B reads its own pane, the prefix taken off");
  assert.equal(desk.reads.at(-1)[1].format, "ansi");
  const screen = parseHtopScreen(body.output);
  assert.equal(screen.ok, true);
  assert.equal(screen.processes.length, 7);
  assert.equal(screen.processes[0].command, "acme-thumbnailer --queue images");
  assert.equal(screen.meters.cpus.length, 16);
});
