import test from "node:test";
import assert from "node:assert/strict";
import { AttachedClaudePanes } from "../src/pane-attach.mjs";
import { runsHtop } from "../src/htop.mjs";
import { lensAgent } from "../public/lens-preference.js";

test("a pane runs htop when a foreground process's program is htop", () => {
  for (const argv of [["htop"], ["/usr/bin/htop"], ["htop", "-d", "10"], ["/snap/bin/htop", "-u", "deploy"]]) {
    assert.equal(runsHtop({ argv }), true, JSON.stringify(argv));
  }
  for (const argv of [["top"], ["btop"], ["bash", "-c", "htop"], ["less", "htop.log"], ["htopx"], [], [7]]) {
    assert.equal(runsHtop({ argv }), false, JSON.stringify(argv));
  }
  assert.equal(runsHtop(null), false);
  assert.equal(runsHtop({ argv: "htop" }), false);
});

test("the snapshot marks an agent-less pane running htop, and only that pane", async () => {
  const table = {
    "w1:p1": [{ pid: 9, argv: ["htop"] }],
    // sudo htop: sudo and htop are both in the foreground
    "w1:p2": [{ pid: 8, argv: ["sudo", "htop"] }, { pid: 10, argv: ["htop"] }],
    "w1:p3": [{ pid: 7, argv: ["bash"] }],
  };
  const herdr = { async paneProcessInfo(id) { return { process_info: { foreground_processes: table[id] ?? [] } }; } };
  const snapshot = { panes: ["w1:p1", "w1:p2", "w1:p3"].map((id) => ({ pane_id: id, terminal_id: `t-${id}` })) };
  snapshot.panes.push({ pane_id: "w1:p4", agent: "claude" });
  await new AttachedClaudePanes({ configDir: "/nowhere" }).enrich(snapshot, herdr);
  assert.deepEqual(snapshot.panes.map((pane) => pane.htop === true), [true, true, false, false]);
  assert.equal(snapshot.panes[0].agent, undefined, "an htop pane is not named an agent");
  assert.equal(snapshot.panes[0].wbs, undefined);
});

test("the Chat lens shows htop for an htop pane, and an agent's chat comes first", () => {
  assert.equal(lensAgent({ htop: true }, null), "htop");
  assert.equal(lensAgent({ wbs: true }, null), "wbs");
  assert.equal(lensAgent({ htop: true, agent: "claude" }, null), "claude");
  assert.equal(lensAgent({}, null), null);
});
