import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { AttachedClaudePanes } from "../src/pane-attach.mjs";
import { WbsService, WbsUnavailable, defaultWbsScript, wbsTargetOf } from "../src/wbs.mjs";

const LIST = JSON.parse(await readFile(new URL("./fixtures/wbs-list.json", import.meta.url), "utf8"));
const SCRIPT = "/home/me/.claude/scripts/plan-status.mjs";

test("a pane runs wbs when node runs plan-status.mjs with no command or tui", () => {
  const home = "/home/me";
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT] }, { home }), { script: SCRIPT, store: null });
  assert.deepEqual(wbsTargetOf({ argv: ["/usr/bin/node", SCRIPT, "tui"] }, { home }), { script: SCRIPT, store: null });
  assert.deepEqual(wbsTargetOf({ argv: ["/opt/node22/bin/node22", "/opt/setup/scripts/plan-status.mjs"] }, { home }),
    { script: "/opt/setup/scripts/plan-status.mjs", store: null });
  // the store it was pointed at goes on to list
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT, "--store", "/data/plans"] }, { home }), { script: SCRIPT, store: "/data/plans" });
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT, "tui", "--store=/data/plans"] }, { home }), { script: SCRIPT, store: "/data/plans" });
  // a relative path stands for the default install
  assert.deepEqual(wbsTargetOf({ argv: ["node", "scripts/plan-status.mjs"] }, { home }), { script: defaultWbsScript(home), store: null });
  assert.equal(defaultWbsScript(home), SCRIPT);
});

test("other commands of the script, other programs and odd shapes are not wbs", () => {
  for (const argv of [
    ["node", SCRIPT, "list", "--json"],
    ["node", SCRIPT, "touch"],
    ["node", SCRIPT, "step", "done", "s1"],
    ["node", SCRIPT, "--store", "/x", "show"],
    ["python3", SCRIPT],
    ["node", "/home/me/plan-status.mjs.bak"],
    ["node", "/home/me/other.mjs"],
    ["/bin/sh", "-c", `node ${SCRIPT}`],
    ["node"],
    [],
    ["node", SCRIPT, 7],
  ]) assert.equal(wbsTargetOf({ argv }), null, JSON.stringify(argv));
  assert.equal(wbsTargetOf(null), null);
  assert.equal(wbsTargetOf({ argv: "node plan-status.mjs" }), null);
});

// A plan-status.mjs that prints what it is told to, in a folder of its own.
async function fakeScript(context, body) {
  const root = await mkdtemp(join(tmpdir(), "herdrabbit-wbs-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  const script = join(root, "scripts", "plan-status.mjs");
  await writeFile(script, body);
  await chmod(script, 0o755);
  return { root, script };
}

const printing = (value) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))});\n`;
const herdrRunning = (argv) => ({ async paneProcessInfo() { return { process_info: { foreground_processes: [{ pid: 9, argv }] } }; } });

test("a wbs pane's plans are what the script's list --json printed, run without a shell", async (context) => {
  const { script } = await fakeScript(context, `
if (process.argv.slice(2).join(" ") !== "list --json") { console.error("wrong args"); process.exit(2); }
${printing(LIST)}`);
  const service = new WbsService({ herdr: herdrRunning(["node", script]) });
  assert.deepEqual(await service.list("w1:p1"), { tasks: LIST });
});

test("the store wbs was pointed at is the one listed", async (context) => {
  const { script } = await fakeScript(context,
    'process.stdout.write(JSON.stringify([{ key: process.argv.slice(2).join(" ") }]));\n');
  const service = new WbsService({ herdr: herdrRunning(["node", script, "--store", "/data/plans"]) });
  assert.deepEqual(await service.list("w1:p1"), { tasks: [{ key: "list --json --store /data/plans" }] });
});

test("a pane that is not wbs, a missing script and a failed list each say why", async (context) => {
  const reason = async (promise) => {
    const error = await promise.then(() => null, (thrown) => thrown);
    assert.ok(error instanceof WbsUnavailable, String(error));
    return error.reason;
  };
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["vim", "notes.md"]) }).list("w1:p1")), "not_wbs");
  // a connected PC's pane: its processes are not this machine's to see
  assert.equal(await reason(new WbsService({ herdr: { async paneProcessInfo() { return null; } } }).list("w1:p1")), "not_wbs");
  assert.equal(await reason(new WbsService({ herdr: {} }).list("w1:p1")), "not_wbs");
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", "/nowhere/scripts/plan-status.mjs"]) }).list("w1:p1")), "wbs_missing");

  // a link named plan-status.mjs to some other program is not run
  const { root } = await fakeScript(context, printing(LIST));
  await writeFile(join(root, "evil.mjs"), "process.exit(0)");
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "evil.mjs"), join(root, "elsewhere", "plan-status.mjs"));
  let ran = 0;
  const run = async () => { ran += 1; return "[]"; };
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", join(root, "elsewhere", "plan-status.mjs")]), run }).list("w1:p1")), "wbs_missing");
  assert.equal(ran, 0);
  // a folder of that name is not a script either
  await mkdir(join(root, "dir", "plan-status.mjs"), { recursive: true });
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", join(root, "dir", "plan-status.mjs")]), run }).list("w1:p1")), "wbs_missing");

  for (const body of ["process.exit(1)", "process.stdout.write('not json')", printing({ tasks: [] }), "setTimeout(() => {}, 60_000)"]) {
    const { script } = await fakeScript(context, body);
    const service = new WbsService({ herdr: herdrRunning(["node", script]), timeoutMs: 1_000 });
    assert.equal(await reason(service.list("w1:p1")), "wbs_failed", body);
  }
});

test("a list larger than the limit is refused, and the run is shared by pages asking at once", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  assert.equal(await new WbsService({ herdr: herdrRunning(["node", script]), maxBytes: 1024 }).list("w1:p1").catch((error) => error.reason), "wbs_failed");
  const calls = [];
  const service = new WbsService({
    herdr: herdrRunning(["node", script]),
    run: async (file, args, options) => {
      calls.push({ file, args, options });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return JSON.stringify(LIST);
    },
  });
  const answers = await Promise.all([service.list("w1:p1"), service.list("w1:p1"), service.list("w1:p1")]);
  assert.equal(calls.length, 1);
  for (const answer of answers) assert.equal(answer.tasks.length, LIST.length);
  assert.equal(calls[0].file, process.execPath);
  assert.deepEqual(calls[0].args.slice(1), ["list", "--json"]);
  assert.equal(calls[0].options.shell, undefined);
  assert.ok(calls[0].options.timeout > 0 && calls[0].options.maxBuffer > 0);
  await service.list("w1:p1");
  assert.equal(calls.length, 2, "a later poll runs it again");
});

test("GET /api/panes/:id/wbs answers the list, or a 404 with the reason", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  const herdr = {
    async snapshot() { return { workspaces: [], tabs: [], panes: [], agents: [] }; },
    async paneProcessInfo(paneId) {
      return { process_info: { foreground_processes: paneId === "w1:p1" ? [{ pid: 9, argv: ["node", script] }] : [{ pid: 8, argv: ["bash"] }] } };
    },
  };
  const app = createHerdrHttpServer({ herdr, csrfToken: "csrf", logger: { error() {}, info() {} } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => new Promise((resolve) => app.server.close(resolve)));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const ok = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p1")}/wbs`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { tasks: LIST });
  const no = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p2")}/wbs`);
  assert.equal(no.status, 404);
  const body = await no.json();
  assert.equal(body.error.code, "wbs_unavailable");
  assert.equal(body.error.details.reason, "not_wbs");
  // another site cannot ask a pane to run it
  const cross = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p1")}/wbs`, { headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } });
  assert.equal(cross.status, 403);
});

test("the snapshot marks an agent-less pane running wbs, and only that pane", async () => {
  const table = {
    "w1:p1": [{ pid: 9, argv: ["node", SCRIPT] }],
    "w1:p2": [{ pid: 8, argv: ["node", SCRIPT, "list"] }],
    "w1:p3": [{ pid: 7, argv: ["bash"] }],
  };
  const herdr = { async paneProcessInfo(id) { return { process_info: { foreground_processes: table[id] ?? [] } }; } };
  const snapshot = { panes: ["w1:p1", "w1:p2", "w1:p3"].map((id) => ({ pane_id: id, terminal_id: `t-${id}` })) };
  snapshot.panes.push({ pane_id: "w1:p4", agent: "claude" });
  await new AttachedClaudePanes({ configDir: "/nowhere" }).enrich(snapshot, herdr);
  assert.deepEqual(snapshot.panes.map((pane) => pane.wbs === true), [true, false, false, false]);
  assert.equal(snapshot.panes[0].agent, undefined, "a wbs pane is not named an agent");
});
