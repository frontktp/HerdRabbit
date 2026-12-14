import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { readAppSource } from "./app-source.mjs";

const userFacingSources = [
  "../public/index.html",
  "../public/app-update.js",
  "../public/ui-model.js",
  "../public/api-client.js",
  "../public/push-notifications.js",
  "../public/sw.js",
  "../public/lens-preference.js",
  "../public/chat/chat-view.js",
  "../public/chat/markdown.js",
  "../public/chat/code-highlight.js",
  "../public/chat/work-blocks.js",
  "../public/chat/conversation-refresh.js",
  "../public/chat/diff.js",
  "../public/wbs/wbs-model.js",
  "../public/wbs/wbs-view.js",
  "../src/wbs.mjs",
  "../public/htop/htop-model.js",
  "../public/htop/htop-view.js",
  "../src/htop.mjs",
  "../src/agent-notifications.mjs",
  "../src/passkey-auth.mjs",
  "../src/http-server.mjs",
  "../src/pane-routes.mjs",
  "../src/file-browser.mjs",
  "../src/ai-accounts.mjs",
  "../src/ai-account-adapters.mjs",
];

test("uses English only for application UI and user-facing messages", async () => {
  assert.doesNotMatch(await readAppSource(), /[가-힣]/u, "public/app.js or public/app/ contains Korean UI copy");
  for (const relativePath of userFacingSources) {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /[가-힣]/u, `${relativePath} contains Korean UI copy`);
  }
});

test("uses concise, natural status copy", async () => {
  const app = await readAppSource();
  const notifications = await readFile(
    new URL("../src/agent-notifications.mjs", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(app, /earlier history/iu);
  assert.match(app, /Loading output…/u);
  assert.match(app, /No open tabs\./u);
  assert.match(app, /Creating workspace…/u);
  assert.match(app, /Signing in…/u);
  assert.match(notifications, /Waiting for your input\./u);
});
