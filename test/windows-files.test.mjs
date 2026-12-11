import test from "node:test";
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { validateBrowsePath } from "../src/file-browser.mjs";
import { requestedFolder } from "../src/project-folder.mjs";
import { credentialRules, protectedPaths } from "../src/protected-paths.mjs";
import { insideRoot, siteOf } from "../src/site-preview.mjs";
import { findPaths, foldersOf, isFolderPath, joinPath, lastName, pathCandidates, splitPath, trimTrailingSlashes } from "../public/path-links.js";
import { breadcrumbSegments, isInsideDirectory, parentDirectory } from "../public/ui-model.js";
import { chatImageTarget, markdownFileTarget } from "../public/chat/markdown.js";
import { resolveImagePath } from "../public/chat/chat-images.js";
import { splitDeliveredPath } from "../public/chat/work-blocks.js";

// A connected Windows PC (src/accounts-peer.mjs) answers with its own paths:
// F:\sprlnd\out\chart.png. These are the places a path is read or built.

// --- Sign-in keys stay closed on a Windows PC ------------------------------

test("a Windows PC's sign-in folders are protected, in any case and with either slash", async () => {
  const rules = credentialRules({ home: "C:\\Users\\admin", env: {}, pathApi: win32 });
  const isProtected = await protectedPaths(rules, async () => new Map()).matcher();
  for (const path of [
    "C:\\Users\\admin\\.aws", "C:\\Users\\admin\\.aws\\credentials", "c:\\users\\ADMIN\\.ssh\\id_ed25519",
    "C:/Users/admin/.ssh/config", "C:\\Users\\admin\\.config\\herdr-bridge\\auth.json",
    "C:\\Users\\admin\\.claude\\.credentials.json", "C:\\Users\\admin\\.claude.json", "C:\\Users\\admin\\.claude.json.backup",
    "C:\\Users\\admin\\.codex\\auth.json", "C:\\Users\\admin\\.git-credentials",
  ]) assert.equal(isProtected(path), true, path);
  for (const path of [
    "C:\\Users\\admin", "C:\\Users\\admin\\HerdRabbit\\README.md", "F:\\sprlnd\\out\\chart.png",
    "C:\\Users\\admin\\.awsome", "C:\\Users\\admin\\.claude\\settings.json",
  ]) assert.equal(isProtected(path), false, path);
});

test("Linux keeps its own rules: case counts and a backslash is part of a name", async () => {
  const rules = credentialRules({ home: "/home/me", env: {}, pathApi: posix });
  const isProtected = await protectedPaths(rules, async () => new Map()).matcher();
  assert.equal(isProtected("/home/me/.ssh/id_ed25519"), true);
  assert.equal(isProtected("/home/me/.SSH/id_ed25519"), false);
  assert.equal(isProtected("/home/me/.ssh\\x"), false);
});

// --- A page and its folder --------------------------------------------------

test("a Windows page's folder is the one it is in, and its files stay inside it", () => {
  assert.deepEqual(siteOf("F:\\sprlnd\\out\\report.html"), { root: "F:\\sprlnd\\out", entry: "report.html" });
  assert.deepEqual(siteOf("F:/sprlnd/report.html"), { root: "F:/sprlnd", entry: "report.html" });
  assert.deepEqual(siteOf("F:\\report.html"), { root: "F:\\", entry: "report.html" });
  assert.deepEqual(siteOf("/home/me/report.html"), { root: "/home/me", entry: "report.html" });
  assert.equal(insideRoot("F:\\sprlnd\\out\\img\\a.png", "F:\\sprlnd\\out"), true);
  assert.equal(insideRoot("f:\\SPRLND\\out\\a.png", "F:/sprlnd/out"), true);
  assert.equal(insideRoot("F:\\sprlnd\\outside.png", "F:\\sprlnd\\out"), false);
  assert.equal(insideRoot("F:\\sprlnd\\out2\\a.png", "F:\\sprlnd\\out"), false);
  assert.equal(insideRoot("F:\\a.png", "F:\\"), true);
  assert.equal(insideRoot("C:\\a.png", "F:\\"), false);
  // and on Linux a backslash is no separator
  assert.equal(insideRoot("/a/b\\c", "/a/b"), false);
});

// --- Paths an agent names ---------------------------------------------------

test("an agent's Windows paths are links, drive and all", () => {
  const paths = (text) => findPaths(text).map((link) => link.path);
  assert.deepEqual(paths("wrote F:\\sprlnd\\out\\chart.png just now"), ["F:\\sprlnd\\out\\chart.png"]);
  assert.deepEqual(paths("see C:/Users/admin/report.html:12"), ["C:/Users/admin/report.html"]);
  assert.deepEqual(paths('open "F:\\my dir\\r.html" now'), ["F:\\my dir\\r.html"]);
  assert.deepEqual(paths("PS F:\\sprlnd> ls"), ["F:\\sprlnd"]);
  assert.deepEqual(paths("/home/me/a.png and F:\\b.png"), ["/home/me/a.png", "F:\\b.png"]);
  // Korean particle after the file name, as for `/…`
  assert.deepEqual(paths("F:\\out\\chart.png를 봐"), ["F:\\out\\chart.png"]);
  // not paths: an address, a lone drive, a version
  assert.deepEqual(paths("https://example.com/a.png C: v1.2"), []);
  // a network share is never a link: opening it would sign the PC in to that host
  assert.deepEqual(paths("see \\\\attacker\\share\\a.png and //attacker/x/b.png"), []);
  assert.equal(isFolderPath("F:\\sprlnd"), true);
  assert.equal(isFolderPath("F:\\"), false);
});

test("Windows paths are split, joined and trimmed by Windows' rules", () => {
  assert.equal(lastName("F:\\sprlnd\\out\\chart.png"), "chart.png");
  assert.equal(lastName("/home/me/a\\b.png"), "a\\b.png");
  assert.deepEqual(splitPath("F:\\sprlnd\\a.png"), { folder: "F:\\sprlnd", name: "a.png" });
  assert.deepEqual(splitPath("F:\\a.png"), { folder: "F:\\", name: "a.png" });
  assert.deepEqual(splitPath("/a.png"), { folder: "/", name: "a.png" });
  assert.equal(joinPath("F:\\sprlnd\\", "out/a.png"), "F:\\sprlnd\\out\\a.png");
  assert.equal(joinPath("/home/me/", "out/a.png"), "/home/me/out/a.png");
  assert.equal(trimTrailingSlashes("F:\\sprlnd\\"), "F:\\sprlnd");
  assert.equal(trimTrailingSlashes("F:\\"), "F:\\");
  // a relative name, looked for in a Windows pane's folder
  assert.deepEqual(pathCandidates("out/chart.png", ["F:\\sprlnd", "/home/me"]), ["F:\\sprlnd\\out\\chart.png", "/home/me/out/chart.png"]);
  assert.deepEqual(pathCandidates("C:\\x\\a.png", ["/home/me"]), ["C:\\x\\a.png"]);
  assert.deepEqual(foldersOf(["F:\\a\\b.png", "F:\\c\\"]), ["F:\\c", "F:\\a"]);
});

// --- The Files tab ------------------------------------------------------------

test("the Files tab goes up a Windows PC's folders to its drive", () => {
  assert.equal(parentDirectory("F:\\sprlnd\\out"), "F:\\sprlnd");
  assert.equal(parentDirectory("F:\\sprlnd"), "F:\\");
  assert.equal(parentDirectory("F:\\"), null);
  assert.equal(parentDirectory("\\\\nas\\share\\x"), null);
  assert.equal(parentDirectory("/home/me"), "/home");
  assert.deepEqual(breadcrumbSegments("F:\\sprlnd\\out", { maxSegments: 9 }), [
    { label: "F:", path: "F:\\" }, { label: "sprlnd", path: "F:\\sprlnd" }, { label: "out", path: "F:\\sprlnd\\out" },
  ]);
  assert.equal(isInsideDirectory("f:\\SPRLND\\a.png", "F:\\sprlnd"), true);
  assert.equal(isInsideDirectory("F:\\sprlnd2\\a.png", "F:\\sprlnd"), false);
  assert.equal(isInsideDirectory("F:\\a.png", "F:\\"), true);
});

// --- The chat ---------------------------------------------------------------

test("a Windows PC's picture shows in the chat, and its file links open", () => {
  assert.equal(chatImageTarget("F:\\sprlnd\\out\\chart.png"), "F:\\sprlnd\\out\\chart.png");
  assert.equal(chatImageTarget("F:/sprlnd/chart.png"), "F:/sprlnd/chart.png");
  assert.equal(chatImageTarget("F:\\sprlnd\\notes.txt"), null);
  assert.equal(chatImageTarget("\\\\nas\\share\\a.png"), null);
  assert.equal(chatImageTarget("https://example.com/a.png"), null);
  assert.equal(resolveImagePath("F:\\sprlnd\\out\\..\\chart.png", null), "F:\\sprlnd\\chart.png");
  assert.equal(resolveImagePath("out/chart.png", "F:\\sprlnd"), "F:\\sprlnd\\out\\chart.png");
  assert.equal(resolveImagePath("out/chart.png", "/home/me"), "/home/me/out/chart.png");
  assert.equal(markdownFileTarget("F:\\sprlnd\\report.html"), "F:\\sprlnd\\report.html");
  assert.equal(markdownFileTarget("C:/a/b.md:12"), "C:/a/b.md");
  assert.equal(markdownFileTarget("mailto:x@y"), null);
  assert.equal(markdownFileTarget("\\\\attacker\\share\\a.html"), null);
  assert.equal(chatImageTarget("//attacker/share/a.png"), null);
  assert.deepEqual(splitDeliveredPath("F:\\sprlnd\\out\\chart.png"), { name: "chart.png", folder: "F:\\sprlnd\\out\\" });
});

// --- Network shares ---------------------------------------------------------

test("a Windows PC opens no network share, however it is spelled", () => {
  for (const path of ["\\\\attacker\\share\\a.png", "//attacker/share/a.png", "\\\\?\\UNC\\attacker\\share\\a.png", "\\\\.\\pipe\\x"]) {
    assert.throws(() => validateBrowsePath(path, { pathApi: win32 }), { code: "invalid_path" }, path);
  }
  assert.equal(validateBrowsePath("F:\\sprlnd\\a.png", { pathApi: win32 }), "F:\\sprlnd\\a.png");
  assert.equal(validateBrowsePath("F:/sprlnd/../a.png", { pathApi: win32 }), "F:\\a.png");
  // Linux is as before
  assert.equal(validateBrowsePath("/home/me/a.png", { pathApi: posix }), "/home/me/a.png");
  // nor does a hub ask for one: a folder or a site root is never a share
  assert.equal(isFolderPath("\\\\attacker\\share"), false);
  assert.equal(siteOf("\\\\attacker\\share\\r.html").root, "/");
  for (const share of ["//nas/share", "/\\nas\\share", "\\\\nas\\share"]) {
    assert.throws(() => requestedFolder(share, { home: "C:\\Users\\me", pathApi: win32 }), { code: "invalid_folder" }, share);
  }
  assert.deepEqual(findPaths("open /\\attacker\\share\\a.png").map((link) => link.path), []);
});
