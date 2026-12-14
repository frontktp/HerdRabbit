// Browser check of the htop lens: a pane whose foreground program is htop
// offers htop | Terminal in its header, and the htop lens shows htop's screen
// read apart: meter bars and the process table on a desktop, CPU, memory and
// load cards and one row per process on a phone. Runs against a fake herdr
// whose pane read answers htop screens captured from htop 3.3.0
// (test/fixtures/htop/). HTOP_LENS_SCREENSHOTS=<folder> keeps pictures of each screen.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { showLens, waitForLensSwitch } from "./header-controls.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const shots = process.env.HTOP_LENS_SCREENSHOTS || null;
if (shots) await mkdir(shots, { recursive: true });
const fixture = (name) => readFile(new URL(`../test/fixtures/htop/${name}.ansi`, import.meta.url), "utf8");
const SCREENS = { wide: await fixture("default-wide"), tree: await fixture("tree"), help: await fixture("help") };
// What the htop pane shows now.
let shown = SCREENS.wide;

const snapshot = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
const htopPane = snapshot.panes.find((pane) => pane.pane_id === "w1:p1");
Object.assign(htopPane, { agent: null, htop: true });
for (const agent of snapshot.agents ?? []) if (agent.pane_id === "w1:p1") agent.agent = null;

const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    const pty = {
      options, exited: new Promise((resolve) => { exit = resolve; }),
      write() {}, resize() {}, pause() {}, resume() {},
      kill() { exit(); },
    };
    setTimeout(() => options.onData("\x1b[?1049hhtop\r\n"), 10);
    return pty;
  },
});
// Reads of the htop pane's screen through the output route (lines 200, read with room to spare).
let reads = 0;
const herdr = {
  async snapshot() { return snapshot; },
  async readPane(paneId, { lines } = {}) {
    if (paneId !== "w1:p1") return "$ \n";
    if (lines >= 200) reads += 1;
    return shown;
  },
  async sendText() {},
  async sendKeys() {},
  async paneScrollToBottom() { return { scroll: null }; },
  async paneProcessInfo(paneId) {
    return { process_info: { foreground_processes: paneId === "w1:p1" ? [{ pid: 4242, argv: ["htop"] }] : [{ pid: 1, argv: ["bash"] }] } };
  },
};
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
// Each screen in both themes.
const shot = async (page, name) => {
  if (!shots) return;
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.waitForTimeout(300); // the theme's colour transitions
    await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
  }
};

try {
  for (const mobile of [false, true]) {
    shown = SCREENS.wide;
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    // the pane's Chat button is its htop
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    assert.equal(await page.locator("#lens-chat").getAttribute("data-view"), "htop");
    assert.equal(await page.locator("#lens-chat .lens-label").textContent(), "htop");
    assert.match(await page.locator("#lens-chat").getAttribute("title"), /^Show htop/u);
    const stage = page.locator(".terminal-stage");
    // A pane never chosen for: htop's view on a phone, the terminal on a desktop.
    assert.equal(await stage.getAttribute("data-lens"), mobile ? "chat" : "terminal");
    if (!mobile) await showLens(page, "chat");
    const pane = page.locator('.htop-pane[data-pane-id="w1:p1"]');
    await pane.waitFor({ state: "visible" });
    // read only: no composer over htop's view
    assert.equal(await page.locator(".input-composer").isVisible(), false, "the composer hides over htop");
    if (mobile) {
      // the phone's tab of this pane is named for its lens, with the htop mark
      const tab = page.locator('#pane-tabs [data-pane-id="w1:p1"]');
      await tab.waitFor({ state: "visible" });
      assert.equal((await tab.innerText()).trim(), "htop");
      assert.equal(await tab.locator(".agent-icon-htop").count(), 1);
    }

    if (!mobile) {
      await pane.locator(".htop-table").waitFor({ state: "visible" });
      assert.equal(await pane.locator(".htop-table tbody tr").count(), 7);
      assert.equal(await pane.locator(".htop-cores .htop-meter").count(), 16);
      assert.deepEqual(await pane.locator(".htop-table thead th").allInnerTexts(),
        ["PID", "USER", "PRI", "NI", "VIRT", "RES", "SHR", "S", "CPU% ▼", "MEM%", "TIME+", "Command"]);
      assert.equal(await pane.locator(".htop-table tbody tr").first().locator("td").last().innerText(), "acme-thumbnailer --queue images");
      assert.match(await pane.locator(".htop-facts").innerText(), /Load average\s+24\.55\s+19\.61\s+23\.36/u);
      await shot(page, "desktop-htop");
      // the lens is read only while shown: switching to the terminal stops it
      await showLens(page, "terminal");
      const before = reads;
      await page.waitForTimeout(4_500);
      assert.ok(reads - before <= 1, `read ${reads - before} times while hidden`);
      await showLens(page, "chat");
      await pane.locator(".htop-table").waitFor({ state: "visible" });
    } else {
      await pane.locator(".htop-row").first().waitFor({ state: "visible" });
      assert.equal(await pane.locator(".htop-row").count(), 7);
      assert.equal(await pane.locator(".htop-table").count(), 0);
      assert.deepEqual(await pane.locator(".htop-card").evaluateAll((cards) => cards.map((card) => card.dataset.meter)),
        ["cpu", "memory", "swap", "load", "tasks", "uptime"]);
      assert.equal(await pane.locator('.htop-card[data-meter="memory"] .htop-card-value').innerText(), "13.1G / 46.9G");
      const first = pane.locator(".htop-row").first();
      assert.equal(await first.locator(".htop-command").innerText(), "acme-thumbnailer --queue images");
      assert.deepEqual(await first.locator(".htop-figure-value").allInnerTexts(), ["99.2%", "0.0%"]);
      // the command reads larger than the small line under it
      const sizes = await first.evaluate((row) => [".htop-command", ".htop-detail"].map((selector) =>
        Number.parseFloat(getComputedStyle(row.querySelector(selector)).fontSize)));
      assert.ok(sizes[0] > sizes[1], `font sizes ${sizes}`);
      // a phone's rows answer a finger: 44px and more
      const heights = await pane.locator(".htop-row").evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
      assert.ok(heights.every((height) => height >= 44), `row heights ${heights}`);
      // nothing wider than the screen
      const body = pane.locator(".htop-body");
      assert.ok(await body.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), "the view fits the width");
      await shot(page, "phone-htop");
      // a long command is cut to the row; pressing the row shows all of it, wrapped
      const longRow = pane.locator('.htop-row[data-pid="3799764"]');
      const command = longRow.locator(".htop-command");
      const cut = (node) => node.scrollWidth > node.clientWidth + 1;
      assert.equal(await command.evaluate(cut), true, "the long command is cut while closed");
      const closedHeight = await longRow.evaluate((row) => row.getBoundingClientRect().height);
      await longRow.locator(".htop-row-open").click();
      await page.waitForFunction(() => document.querySelector('.htop-row[data-pid="3799764"] .htop-row-open')?.getAttribute("aria-expanded") === "true");
      assert.equal(await command.evaluate(cut), false, "the whole command shows once open");
      assert.equal(await command.innerText(), "acme-db-backup --target /mnt/backup/acme 9999");
      assert.ok(await longRow.evaluate((row) => row.getBoundingClientRect().height) > closedHeight, "the open row wraps");
      // it stays open over the next read
      await page.waitForTimeout(2_500);
      assert.equal(await longRow.locator(".htop-row-open").getAttribute("aria-expanded"), "true");
      assert.ok(await body.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), "the open row fits the width");
      // scrolled away from the open row, which keeps the focus, the list stays where it is over the next read
      const scroll = await body.evaluate((node) => {
        const row = node.querySelector('.htop-row[data-pid="3799764"]');
        const outOfView = () => {
          const [box, item] = [node.getBoundingClientRect(), row.getBoundingClientRect()];
          return item.bottom <= box.top || item.top >= box.bottom;
        };
        for (const top of [0, node.scrollHeight]) {
          node.scrollTop = top;
          if (outOfView()) break;
        }
        return { top: node.scrollTop, room: node.scrollHeight - node.clientHeight, outOfView: outOfView() };
      });
      assert.ok(scroll.room > 0, "the phone's list scrolls");
      assert.ok(scroll.outOfView, "the open row is scrolled out of view");
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".htop-row")?.getAttribute("data-pid")), "3799764");
      // the next read has the row at another CPU%, so the list is drawn again
      shown = SCREENS.wide.replace(/(3799764 .*S) {3}0\.0/u, "$1  12.5");
      assert.notEqual(shown, SCREENS.wide);
      await page.waitForFunction(() => document.querySelector('.htop-row[data-pid="3799764"] .htop-figure-value')?.textContent === "12.5%", null, { timeout: 6_000 });
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".htop-row")?.getAttribute("data-pid")), "3799764", "the open row has the focus again");
      assert.equal(await body.evaluate((node) => node.scrollTop), scroll.top, "a redraw does not scroll back to the open row");
      shown = SCREENS.wide;
      // in the page, not through a locator: a redraw every 2 s replaces the row
      await page.evaluate(() => document.querySelector('.htop-row[data-pid="3799764"]')?.scrollIntoView({ block: "nearest" }));
      await shot(page, "phone-htop-open");
    }

    // a new screen shows within a read or two
    shown = SCREENS.tree;
    const firstCommand = mobile ? pane.locator(".htop-row .htop-command").first() : pane.locator(".htop-table tbody tr td:last-child").first();
    await page.waitForFunction((selector) => document.querySelector(selector)?.textContent === "htop -F a",
      mobile ? '.htop-pane[data-pane-id="w1:p1"] .htop-row .htop-command' : '.htop-pane[data-pane-id="w1:p1"] .htop-table tbody tr td:last-child',
      { timeout: 6_000 });
    assert.equal(await firstCommand.innerText(), "htop -F a");
    assert.match(await pane.locator(".htop-status").innerText(), /sorted by PID/u);

    // htop's help on its screen: the view says so and takes the user to the terminal
    shown = SCREENS.help;
    const back = pane.locator('.htop-empty [data-action="terminal"]');
    await back.waitFor({ state: "visible", timeout: 6_000 });
    await shot(page, mobile ? "phone-htop-help" : "desktop-htop-help");
    await back.click();
    await page.waitForFunction(() => document.querySelector(".terminal-stage").dataset.lens === "terminal");
    // the Terminal lens has its composer back
    assert.equal(await page.locator(".input-composer").isVisible(), true, "the composer is back over the terminal");
    assert.deepEqual(errors, []);
    console.log({ mobile, htopButton: true, shown: true, composerHidden: true });
    await context.close();
  }
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
}
