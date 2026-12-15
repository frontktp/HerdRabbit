// Browser check of what the snapshot read every two seconds redraws. The
// sidebar and the phone's pane tabs are kept as they are while nothing they
// show changes; a change (a status, a name, a new pane) still shows on the next
// read. A phone sidebar that is shut is drawn as it opens, with what changed
// meanwhile.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const template = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
let snapshot = structuredClone(template);
const { server } = createHerdrHttpServer({ herdr: {
  async snapshot() { return structuredClone(snapshot); }, async readPane() { return "ready"; },
}, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ args: ["--no-sandbox"] });
// The next snapshot read, drawn.
async function nextRead(page) {
  await page.waitForResponse((response) => new URL(response.url()).pathname === "/api/snapshot", { timeout: 10_000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
const agent = (paneId) => snapshot.agents.find((item) => item.pane_id === paneId);
try {
  // ---- a wide screen: the sidebar is always on screen
  {
    snapshot = structuredClone(template);
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator('.pane-button[data-pane-id="w2:p1"]').waitFor();
    await nextRead(page);
    await page.evaluate(() => { window.keptRow = document.querySelector('.pane-button[data-pane-id="w2:p1"]'); });
    await nextRead(page);
    await nextRead(page);
    assert.equal(await page.evaluate(() => window.keptRow.isConnected), true, "an unchanged snapshot leaves the rows in place");

    agent("w2:p1").state = "blocked";
    await nextRead(page);
    assert.equal(await page.locator('.pane-button[data-pane-id="w2:p1"]').getAttribute("data-status"), "blocked", "a status change shows");
    snapshot.workspaces.find((item) => item.workspace_id === "w2").label = "Renamed workspace";
    snapshot.panes.push({ pane_id: "w2:p9", tab_id: "w2:t1", workspace_id: "w2", label: "New agent" });
    await nextRead(page);
    assert.equal(await page.locator(".workspace-heading h3", { hasText: "Renamed workspace" }).count(), 1, "a rename shows");
    assert.equal(await page.locator('[data-pane-id="w2:p9"]').count() > 0, true, "a new pane shows");
    assert.deepEqual(errors, []);
    await page.close();
  }

  // ---- a phone: the sidebar is a drawer, shut until opened
  {
    snapshot = structuredClone(template);
    agent("w1:p2").state = "idle";
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await page.locator("#pane-tabs [role=tab]").first().waitFor();
    await nextRead(page);

    // The pane tabs: a status changes the tab in place, a name builds them anew.
    await page.evaluate(() => { window.keptStrip = document.querySelector("#pane-tabs .ui-tab-strip"); });
    const tab = page.locator('#pane-tabs [role=tab][data-pane-id="w1:p2"]');
    assert.equal(await tab.locator(".pane-tab-dot").count(), 0);
    agent("w1:p2").state = "blocked";
    await nextRead(page);
    assert.equal(await tab.getAttribute("data-status"), "blocked", "a tab shows a status change");
    assert.equal(await tab.locator(".pane-tab-dot.state-blocked").count(), 1, "and its dot");
    assert.match(await tab.getAttribute("aria-label"), /, /u);
    assert.equal(await page.evaluate(() => window.keptStrip.isConnected), true, "a status change keeps the strip");
    agent("w1:p2").state = "idle";
    await nextRead(page);
    assert.equal(await tab.locator(".pane-tab-dot").count(), 0, "an idle pane's dot goes");
    // a shell pane is named for its folder
    snapshot.panes.find((item) => item.pane_id === "w1:p2").cwd = "/work/renamed-folder";
    await nextRead(page);
    assert.equal(await page.evaluate(() => window.keptStrip.isConnected), false, "a name change builds the strip anew");
    assert.match(await page.locator('#pane-tabs [role=tab][data-pane-id="w1:p2"]').textContent(), /renamed-folder/u);
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector(".terminal-stage")).getPropertyValue("--pane-tabs-clearance")), "0px");

    // The shut sidebar is not redrawn ...
    await page.evaluate(() => { window.listBefore = document.querySelector("#workspace-list").innerHTML; });
    snapshot.panes.push({ pane_id: "w2:p9", tab_id: "w2:t1", workspace_id: "w2", label: "New agent" });
    agent("w2:p1").state = "done";
    await nextRead(page);
    await nextRead(page);
    assert.equal(await page.evaluate(() => document.querySelector("#workspace-list").innerHTML === window.listBefore), true,
      "a shut phone sidebar is left as it is");
    // ... and opens with what changed meanwhile, drawn before it shows.
    await page.evaluate(() => {
      window.drawnOnOpen = null;
      const observer = new MutationObserver(() => {
        if (!document.body.classList.contains("sidebar-open")) return;
        observer.disconnect();
        window.drawnOnOpen = Boolean(document.querySelector('#workspace-list [data-pane-id="w2:p9"]'));
      });
      observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    });
    await page.locator("#mobile-sidebar-open").click();
    await page.waitForFunction(() => document.body.classList.contains("sidebar-open"));
    assert.equal(await page.evaluate(() => window.drawnOnOpen), true, "the rows are drawn before the sidebar slides in");
    assert.equal(await page.locator('.pane-button[data-pane-id="w2:p1"]').getAttribute("data-status"), "done");
    // Open, it follows the snapshot again.
    agent("w2:p1").state = "blocked";
    await nextRead(page);
    assert.equal(await page.locator('.pane-button[data-pane-id="w2:p1"]').getAttribute("data-status"), "blocked");
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log("sidebar redraw check passed");
} finally {
  await browser.close();
  server.close();
}
