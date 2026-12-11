import test from "node:test";
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { HerdrClient, WINDOWS_ENTER_SETTLE_MS } from "../src/herdr-client.mjs";
import { isFolder, isFolderRequest, projectFolder, requestedFolder } from "../src/project-folder.mjs";
import { isAbsoluteFolder, workspaceFolder } from "../public/app/folder-field.js";
import { mirrorInputParts, sendMirrorInput } from "../public/mirror-input.js";

// --- Folders on a Windows PC ----------------------------------------------

test("a Windows folder is a folder, so a Windows PC's tabs open in it", () => {
  for (const folder of ["F:\\sprlnd", "C:\\Users\\admin", "c:/work", "/home/me"]) {
    assert.equal(isFolder(folder), true, folder);
    assert.equal(isFolderRequest(folder), true, folder);
    assert.equal(isAbsoluteFolder(folder), true, folder);
  }
  // a network share is never a folder here: reaching it signs the PC in to that host
  for (const folder of ["sprlnd", "F:", "F:sprlnd", "\\\\", "\\sprlnd", "", "\\\\nas\\share\\x", "//nas/share"]) {
    assert.equal(isFolder(folder), false, JSON.stringify(folder));
    assert.equal(isAbsoluteFolder(folder), false, JSON.stringify(folder));
  }
  // one line, as before
  assert.equal(isFolder("C:\\a\nb"), false);
  // the home folder, either way round
  for (const request of ["~", "~/work", "~\\work"]) assert.equal(isFolderRequest(request), true, request);
  assert.equal(isFolderRequest("~work"), false);
});

test("`~` on a Windows PC is its home folder, not a refusal", () => {
  const home = "C:\\Users\\admin";
  assert.equal(requestedFolder("~", { home, pathApi: win32 }), "C:\\Users\\admin");
  assert.equal(requestedFolder("~\\HerdRabbit", { home, pathApi: win32 }), "C:\\Users\\admin\\HerdRabbit");
  assert.equal(requestedFolder("~/HerdRabbit", { home, pathApi: win32 }), "C:\\Users\\admin\\HerdRabbit");
  assert.equal(requestedFolder("F:\\sprlnd", { home, pathApi: win32 }), "F:\\sprlnd");
  // and on Linux nothing changes
  assert.equal(requestedFolder("~/work", { home: "/home/me", pathApi: posix }), "/home/me/work");
  assert.throws(() => requestedFolder("work", { home: "/home/me", pathApi: posix }), { code: "invalid_folder" });
});

test("a Windows workspace's folder is the one a new tab offers", () => {
  const panes = [{ workspace_id: "w1", cwd: "F:\\sprlnd", foreground_cwd: null }];
  assert.equal(projectFolder({ panes }, "w1"), "F:\\sprlnd");
  assert.equal(workspaceFolder(panes, "w1"), "F:\\sprlnd");
});

// --- Enter after text on Windows ----------------------------------------

function recordingRunner() {
  const calls = [];
  return { calls, runner: async (binary, args) => { calls.push(args); return { stdout: "", stderr: "" }; } };
}

test("on Windows a message's Enter goes a moment after its text, so Codex sends it", async () => {
  const fake = recordingRunner();
  const waited = [];
  const client = new HerdrClient({ runner: fake.runner, enterSettleMs: WINDOWS_ENTER_SETTLE_MS, sleep: async (ms) => { waited.push(ms); } });
  await client.sendText("w1:p2", "fix the test", { submit: true });
  assert.deepEqual(fake.calls, [
    ["pane", "send-text", "w1:p2", "fix the test"],
    ["pane", "send-keys", "w1:p2", "enter"],
  ]);
  assert.deepEqual(waited, [WINDOWS_ENTER_SETTLE_MS]);
  // Codex's window is 120 ms: the wait outlasts it
  assert.ok(WINDOWS_ENTER_SETTLE_MS > 120);
});

test("elsewhere a message still goes in one `pane run`", async () => {
  const fake = recordingRunner();
  const client = new HerdrClient({ runner: fake.runner, enterSettleMs: 0, sleep: async () => assert.fail("no wait") });
  await client.sendText("w1:p2", "fix the test", { submit: true });
  assert.deepEqual(fake.calls, [["pane", "run", "w1:p2", "fix the test"]]);
});

test("on Windows an Enter typed straight after text waits out the rest of the window", async () => {
  const fake = recordingRunner();
  const waited = [];
  let clock = 1_000;
  const client = new HerdrClient({
    runner: fake.runner, enterSettleMs: 250, now: () => clock, sleep: async (ms) => { waited.push(ms); clock += ms; },
  });
  await client.sendText("w1:p9", "ls", { submit: false });
  clock += 40;
  await client.sendKeys("w1:p9", ["enter"]);
  assert.deepEqual(waited, [210]);
  // a later Enter, or a key that is not Enter or Tab, does not wait
  await client.sendText("w1:p9", "x", { submit: false });
  clock += 40;
  await client.sendKeys("w1:p9", ["left"]);
  await client.sendKeys("w1:p9", ["enter"]);
  assert.deepEqual(waited, [210]);
  assert.deepEqual(fake.calls.map((args) => args.slice(0, 2).concat(args.slice(3))), [
    ["pane", "send-text", "ls"], ["pane", "send-keys", "enter"],
    ["pane", "send-text", "x"], ["pane", "send-keys", "left"], ["pane", "send-keys", "enter"],
  ]);
});

// --- Typing into a mirrored pane -----------------------------------------

test("typing into a mirror becomes text and named keys, in order", () => {
  assert.deepEqual(mirrorInputParts("ls -la"), [{ text: "ls -la" }]);
  assert.deepEqual(mirrorInputParts("\r"), [{ keys: ["enter"] }]);
  assert.deepEqual(mirrorInputParts("ab\rc"), [{ text: "ab" }, { keys: ["enter"] }, { text: "c" }]);
  assert.deepEqual(mirrorInputParts("\x7f"), [{ keys: ["backspace"] }]);
  assert.deepEqual(mirrorInputParts("\t"), [{ keys: ["tab"] }]);
  assert.deepEqual(mirrorInputParts("\x1b[Z"), [{ keys: ["shift+tab"] }]);
  assert.deepEqual(mirrorInputParts("\x03"), [{ keys: ["ctrl+c"] }]);
  assert.deepEqual(mirrorInputParts("\n"), [{ keys: ["ctrl+j"] }]);
  assert.deepEqual(mirrorInputParts("\x1b"), [{ keys: ["esc"] }]);
  assert.deepEqual(mirrorInputParts("\x1b\r"), [{ keys: ["alt+enter"] }]);
  assert.deepEqual(mirrorInputParts("\x1bb"), [{ keys: ["alt+b"] }]);
  assert.deepEqual(mirrorInputParts("한글 입력"), [{ text: "한글 입력" }]);
});

test("arrows, editing keys and function keys get herdr's names, with their modifiers", () => {
  const keys = (data) => mirrorInputParts(data).map((part) => part.keys?.[0]);
  assert.deepEqual(keys("\x1b[A\x1b[B\x1b[C\x1b[D"), ["up", "down", "right", "left"]);
  assert.deepEqual(keys("\x1bOA\x1bOH\x1bOP"), ["up", "home", "f1"]);
  assert.deepEqual(keys("\x1b[H\x1b[F\x1b[3~\x1b[5~\x1b[6~\x1b[2~"), ["home", "end", "delete", "pageup", "pagedown", "insert"]);
  assert.deepEqual(keys("\x1b[1;5D\x1b[1;2A\x1b[3;5~"), ["ctrl+left", "shift+up", "ctrl+delete"]);
  assert.deepEqual(keys("\x1b[15~\x1b[24~"), ["f5", "f12"]);
});

test("a paste is text, its line breaks included; a terminal's answers are not typed", () => {
  assert.deepEqual(mirrorInputParts("\x1b[200~line one\r\nline two\x1b[201~"), [{ text: "line one\nline two" }]);
  // a cursor report, a device attributes answer, a mouse report, a focus report, an OSC answer
  assert.deepEqual(mirrorInputParts("\x1b[12;5R\x1b[?1;2c\x1b[<0;10;5M\x1b[I\x1b]11;rgb:0000/0000/0000\x07"), []);
  assert.deepEqual(mirrorInputParts("a\x1b[12;5Rb"), [{ text: "ab" }]);
});

test("each part goes to the mirrored pane through the socket, in order", () => {
  const sent = [];
  sendMirrorInput((item) => { sent.push(item); return Promise.resolve(); }, "w1:p2", "git status\r");
  assert.deepEqual(sent, [
    { paneId: "w1:p2", text: "git status", submit: false },
    { paneId: "w1:p2", keys: ["enter"] },
  ]);
});
