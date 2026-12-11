import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

// A page module that imports a file the server does not serve fails to load,
// and with it every module that imports it: app.js's import of a new file
// left out of STATIC_FILES leaves a blank page. Every relative import under
// public/ must name a path the server answers.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(root, "public");
const server = readFileSync(join(root, "src/http-server.mjs"), "utf8");

function served(path) {
  // public/app/ is served whole, file by file (http-server.mjs, readdirSync).
  if (/^\/app\/[^/]+\.js$/u.test(path)) return true;
  return server.includes(`["${path}", {`);
}

function pageModules(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === "vendor" ? [] : pageModules(path);
    return entry.name.endsWith(".js") && entry.name !== "sw.js" ? [path] : [];
  });
}

test("every module a page script imports is one the server serves", () => {
  const missing = [];
  for (const file of pageModules(publicDir)) {
    const source = readFileSync(file, "utf8");
    const from = `/${relative(publicDir, dirname(file)).split("\\").join("/")}`;
    for (const [, spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"'?]+)(?:\?[^"']*)?["']/gu)) {
      const path = posix.normalize(posix.join(from, spec));
      if (!served(path)) missing.push(`${relative(root, file)} imports ${path}`);
    }
  }
  assert.deepEqual(missing, []);
});
