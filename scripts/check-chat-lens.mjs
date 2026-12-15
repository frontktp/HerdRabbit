// Browser check of the Chat / Terminal lens: a Claude pane's conversation and
// its terminal in the same place, switched by the header buttons and Mod+J.
// Switching only shows one and hides the other: no attach, detach or screen
// watch goes out, the composer's draft stays, and each lens keeps its scroll.
// Runs against a fake herdr and a transcript in a temporary Claude folder.
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { PaneAttachments } from "../src/pane-attachments.mjs";
import { claudeProjectDir } from "../src/conversation/claude.mjs";
import { ConversationService } from "../src/conversation/service.mjs";
import { localTranscriptStore } from "../src/conversation/stores.mjs";
import { showLens, waitForLensSwitch, terminalShows as terminalShowsIn } from "./header-controls.mjs";
import { probeTerminals, terminalRenderer } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const SESSION = "0d3f6c1e-8a3b-4c55-9d2e-6f7a8b9c0d1e";
const CWD = "/work/chat-lens";
const root = await mkdtemp(join(tmpdir(), "herdrabbit-chat-lens-"));
const configDir = join(root, "claude");
const project = join(configDir, "projects", claudeProjectDir(CWD));
await mkdir(project, { recursive: true });
const transcript = join(project, `${SESSION}.jsonl`);

const jsonl = (entries) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
const at = (n, seconds = 0) => new Date(Date.UTC(2026, 9, 1, 9, 0, 0) + n * 60_000 + seconds * 1000).toISOString();
// A user message long enough to fold to its first 12 lines.
const LONG_PROMPT = Array.from({ length: 20 }, (_, n) => `long prompt line ${n + 1}`).join("\n");
// The last exchange's agent also sends a subagent off, and answers with a long block.
const LONG_CODE = Array.from({ length: 35 }, (_, line) => `const line${line} = "<b>${line}</b>"; // note`).join("\n");
// One exchange: a prompt, a command the agent ran, its output, and an answer.
const exchange = (n) => [
  { type: "user", uuid: `u${n}`, parentUuid: null, timestamp: at(n), message: { role: "user", content: n === 68 ? LONG_PROMPT : `prompt ${n}` } },
  { type: "assistant", timestamp: at(n, 2), message: { role: "assistant", stop_reason: "tool_use", content: [
    { type: "text", text: `Looking at step ${n}.` },
    { type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: `ls step-${n}`, description: "List the step" } },
    ...(n === 69 ? [{ type: "tool_use", id: "toolu_task", name: "Task", input: { description: "Explore the step folder", prompt: "Look around", subagent_type: "Explore" } }] : []),
  ] } },
  { type: "user", timestamp: at(n, 3), message: { role: "user", content: [
    { type: "tool_result", tool_use_id: `toolu_${n}`, content: n === 69 ? `${"line\n".repeat(900)}end of output` : `step-${n}.txt` },
    ...(n === 69 ? [{ type: "tool_result", tool_use_id: "toolu_task", content: "Found two files." }] : []),
  ] } },
  { type: "assistant", timestamp: at(n, 9), message: { role: "assistant", stop_reason: "end_turn", content: [
    { type: "text", text: `Answer ${n} with **bold**, \`code\`, <script>alert(1)</script> and notes in /tmp/notes.md.\n\n- one\n- two\n\n\`\`\`js\nconsole.log(${n});\n\`\`\`` +
      (n === 69 ? `\n\n\`\`\`js\n${LONG_CODE}\n\`\`\`` : "") },
  ] } },
];
await writeFile(transcript, jsonl(Array.from({ length: 70 }, (_, n) => exchange(n)).flat()));

const snapshot = JSON.parse(await readFile(new URL("../test/fixtures/fake-state.template.json", import.meta.url), "utf8")).snapshot;
const claudePane = snapshot.panes.find((pane) => pane.pane_id === "w1:p1");
Object.assign(claudePane, { agent: "claude", cwd: CWD, agent_session: { agent: "claude", kind: "id", value: SESSION } });
// The agent is done: its last turn reads as finished work, not "Working…".
snapshot.agents.find((agent) => agent.pane_id === "w1:p1").state = "done";

const ptys = [];
const sentTexts = [];
const scrollBottoms = [];
let failScrollBottoms = 0;
const attachments = new PaneAttachments({
  log: () => {},
  options: { holdMs: 5, heldRetryMs: 60_000, relookupForMs: 200 },
  resolveTerminal: async (paneId) => ({ command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}` }),
  spawnPty: (options) => {
    let exit;
    const pty = {
      options, written: "", exited: new Promise((resolve) => { exit = resolve; }),
      write(data) { this.written += data; options.onData(data); },
      resize() {}, pause() {}, resume() {},
      kill() { exit(); },
    };
    ptys.push(pty);
    setTimeout(() => options.onData("\x1b[?1049hready terminal\r\n$ "), 10);
    return pty;
  },
});
const herdr = {
  async snapshot() { return snapshot; },
  async readPane() { return "screen\n$ "; },
  async sendText(paneId, text) { sentTexts.push({ paneId, text }); },
  async sendKeys() {},
  // the shared view of the pane going to the newest output, as the page asks
  async paneScrollToBottom(paneId) {
    scrollBottoms.push(paneId);
    if (failScrollBottoms > 0) {
      failScrollBottoms -= 1;
      throw new Error("herdr went away for a moment");
    }
    return { scroll: null };
  },
};
const { server } = createHerdrHttpServer({
  herdr,
  attachments,
  conversations: new ConversationService({ herdr, localStore: localTranscriptStore({ configDir }) }),
  logger: { info() {}, error() {} },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
// WebGL on (headless Chromium's SwiftShader): the terminal draws on a canvas,
// and what it shows is read from xterm itself (terminal-probe.mjs).
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  for (const mobile of [false, true]) {
    ptys.length = 0;
    scrollBottoms.length = 0;
    const context = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
      viewport: { width: mobile ? 390 : 1280, height: 844 } });
    await probeTerminals(context);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // What the page sends on its terminal socket, and which conversation pages it reads.
    const frames = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      try { frames.push(JSON.parse(payload)); } catch {}
    }));
    const reads = [];
    page.on("request", (request) => {
      if (request.url().includes("/conversation?") || request.url().endsWith("/conversation")) {
        reads.push({ url: request.url(), ifNoneMatch: request.headers()["if-none-match"] ?? null });
      }
    });
    const typesSince = (count, types) => frames.slice(count).filter((frame) => types.includes(frame.type)).map((frame) => frame.type);
    // What the terminal shows. A terminal hidden under the chat draws no rows
    // (xterm pauses while it is off screen), so there it is the output its
    // socket brought.
    const received = [];
    page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => received.push(String(payload))));
    const terminalShows = (text, timeout) => terminalShowsIn(page, received, text, timeout);
    const shows = (text) => terminalShows(text);
    const lens = () => page.locator(".terminal-stage").getAttribute("data-lens");
    const expectScrollBottoms = async (wanted, message) => {
      const deadline = Date.now() + 3000;
      while (scrollBottoms.length < wanted.length && Date.now() < deadline) await page.waitForTimeout(50);
      await page.waitForTimeout(150);
      assert.deepEqual(scrollBottoms, wanted, message);
    };
    const chat = page.locator('.chat-pane[data-pane-id="w1:p1"]');
    const scroller = chat.locator(".chat-scroll");

    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await waitForLensSwitch(page);
    await shows("ready terminal");
    // A terminal under the chat has no size yet and keeps the DOM renderer until shown.
    if (!mobile) assert.equal(await terminalRenderer(page, "#terminal-xterm"), "webgl", "the terminal draws with WebGL");
    // A pane never chosen for: Chat on a phone, Terminal on a desktop.
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    assert.equal(await lens(), mobile ? "chat" : "terminal", "the default lens follows the device");
    if (!mobile) await showLens(page, "chat");
    await chat.locator(".chat-turn-agent").first().waitFor({ state: "visible" });
    assert.equal(await lens(), "chat");
    assert.equal(await page.locator("#terminal-xterm").isVisible(), false, "the terminal is hidden under the chat");

    // The muted context and the bold title read as one line: their text baselines match.
    // A phone shows only the context's last part, the session's name; a desktop all of it.
    const heading = await page.evaluate(() => {
      const element = document.querySelector("#pane-context");
      const parts = [...element.querySelectorAll(".pane-context-part")].map((part) => part.textContent);
      return { shown: element.innerText.trim(), parts };
    });
    assert.ok(heading.parts.length > 1, `the context has several parts: ${heading.parts}`);
    assert.equal(heading.shown, mobile ? heading.parts.at(-1) : heading.parts.join(" / "), "the header context");
    const baselines = () => page.evaluate(async () => {
      await document.fonts.ready;
      const probe = document.createElement("canvas").getContext("2d");
      const measure = (selector) => {
        const element = document.querySelector(selector);
        // the first text shown: a phone hides all but the context's last part
        const node = [...element.childNodes].flatMap((child) => child.nodeType === 3 ? [child] : [...child.childNodes])
          .find((child) => child.nodeType === 3 && child.textContent.trim() && child.parentElement.getClientRects().length > 0);
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        const style = getComputedStyle(node.parentElement);
        probe.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        return { baseline: rect.top + probe.measureText("Hg").fontBoundingBoxAscent, centre: rect.top + rect.height / 2 };
      };
      return { context: measure("#pane-context"), title: measure("#pane-title") };
    });
    // CHAT_LENS_SCREENSHOTS=<folder> keeps a picture of the chat in both themes.
    for (const theme of ["dark", "light"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await page.waitForTimeout(300); // let the theme's colour transitions finish
      const { context: ctx, title: ttl } = await baselines();
      assert.ok(Math.abs(ctx.baseline - ttl.baseline) <= 1,
        `${mobile ? "phone" : "desktop"} ${theme}: context baseline ${ctx.baseline} vs title ${ttl.baseline}`);
      if (process.env.CHAT_LENS_SCREENSHOTS) {
        await page.locator(".terminal-heading").screenshot({ path: join(process.env.CHAT_LENS_SCREENSHOTS, `header-${mobile ? "phone" : "desktop"}-${theme}.png`) });
      }
    }
    // On a desktop the sidebar's footer sits on the composer's row: its top
    // line meets the chat's bottom edge band and its buttons share the row's middle.
    if (!mobile) {
      const look = await page.evaluate(() => {
        const box = (selector) => document.querySelector(selector)?.getBoundingClientRect();
        const footer = box(".navigator-footer");
        const button = box(".navigator-footer .settings-button");
        const composer = box(".input-composer textarea, .input-composer input, .input-composer");
        return footer && button && composer
          ? { buttonMiddle: button.top + button.height / 2, composerMiddle: composer.top + composer.height / 2 }
          : null;
      });
      assert.ok(look, "the footer or the composer is missing");
      assert.ok(Math.abs(look.buttonMiddle - look.composerMiddle) <= 2,
        `the sidebar footer's buttons are off the composer's row: ${JSON.stringify(look)}`);
    }
    // A click on the conversation hands the typing to the composer on a
    // desktop, as a Chat cell's does; not a click on one of its controls, not
    // one ending a text selection, and never on a phone (its keyboard would
    // cover the chat).
    {
      const focused = () => page.evaluate(() => document.activeElement?.id === "terminal-input");
      await page.locator("#terminal-input").evaluate((node) => node.blur());
      const text = page.locator(".chat-turn-agent .markdown").first();
      await text.click();
      assert.equal(await focused(), !mobile, `${mobile ? "phone" : "desktop"}: a click on the chat's text ${mobile ? "raised the keyboard" : "left the composer unfocused"}`);
      if (!mobile) {
        await page.locator("#terminal-input").evaluate((node) => node.blur());
        await page.locator(".chat-scroll button:visible").first().click();
        assert.equal(await focused(), false, "a click on a chat button moved the typing to the composer");
        await page.locator("#terminal-input").evaluate((node) => node.blur());
        const box = await text.boundingBox();
        await page.mouse.move(box.x + 4, box.y + 6);
        await page.mouse.down();
        await page.mouse.move(box.x + Math.min(120, box.width - 4), box.y + 6, { steps: 4 });
        await page.mouse.up();
        assert.equal(await focused(), false, "ending a text selection moved the typing to the composer");
        await page.evaluate(() => window.getSelection()?.removeAllRanges());
      }
    }
    // One line of the composer is the buttons' 44px whatever the text size:
    // larger letters (up to the chat's 24px) take room from the padding, the
    // buttons stay a 44px square, and only a line too tall for 44px grows it.
    {
      const sizes = await page.evaluate(async () => {
        const measure = () => ({
          buttons: [".send-button", ".attach-button", ".dictate-button"]
            .map((selector) => document.querySelector(`.input-composer ${selector}`))
            .filter((button) => button && button.offsetParent)
            .map((button) => [Math.round(button.getBoundingClientRect().width), Math.round(button.getBoundingClientRect().height)]),
          text: Math.round(document.querySelector(".input-composer textarea").getBoundingClientRect().height),
        });
        const at = async (size) => {
          document.body.style.setProperty("--composer-font-size", size);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return measure();
        };
        const result = { normal: measure(), large: await at("24px"), huge: await at("32px") };
        document.body.style.removeProperty("--composer-font-size");
        return result;
      });
      assert.ok(sizes.normal.buttons.length > 0, "the composer shows its buttons");
      for (const { buttons } of Object.values(sizes)) {
        for (const size of buttons) assert.deepEqual(size, [44, 44], `a composer button is a 44px square at any text size: ${JSON.stringify(sizes)}`);
      }
      assert.equal(sizes.normal.text, 44, `one line of the composer is 44px: ${JSON.stringify(sizes)}`);
      assert.equal(sizes.large.text, 44, `24px letters still fit one 44px line: ${JSON.stringify(sizes)}`);
      assert.ok(sizes.huge.text > 44, `a line too tall for 44px grows the box: ${JSON.stringify(sizes)}`);
    }
    if (process.env.CHAT_LENS_SCREENSHOTS) {
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await page.waitForTimeout(300); // let the theme's colour transitions finish
        await page.screenshot({ path: join(process.env.CHAT_LENS_SCREENSHOTS, `chat-${mobile ? "phone" : "desktop"}-${theme}.png`) });
      }
    }

    // The answer's markdown is drawn, its script tag is only text, and the file path opens.
    const answer = chat.locator(".chat-turn-agent").last();
    assert.match(await answer.locator(".markdown strong").first().textContent(), /bold/u);
    assert.equal(await chat.locator("script").count(), 0, "no markup from the transcript reaches the page");
    assert.match(await answer.textContent(), /<script>alert\(1\)<\/script>/u);
    assert.equal(await answer.locator(".md-code pre").first().textContent(), "console.log(69);");
    // A js block is coloured: spans whose text is the code, the text unchanged.
    assert.deepEqual(await answer.locator(".md-code pre").first().locator(".md-tok").evaluateAll((spans) => spans.map((span) => [span.className, span.textContent])),
      [["md-tok is-number", "69"]]);
    // A long block shows its first 20 lines, then all of them on request.
    const long = answer.locator(".md-code.is-folded");
    assert.equal(await long.locator("pre").textContent(), LONG_CODE, "the coloured block keeps its text");
    assert.equal(await long.locator("pre b").count(), 0, "the code's tags stay text");
    assert.ok(await long.locator(".md-tok.is-keyword").count() >= 35);
    const lineBox = () => long.locator("pre").evaluate((pre) => {
      const style = getComputedStyle(pre);
      return { height: pre.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom), line: parseFloat(style.lineHeight) };
    });
    const folded = await lineBox();
    assert.ok(Math.abs(folded.height / folded.line - 20) < 0.5, `folded to 20 lines: ${JSON.stringify(folded)}`);
    const more = long.locator(".md-code-more");
    assert.equal(await more.textContent(), "Show all 35 lines");
    if (mobile) assert.ok((await more.boundingBox()).height >= 44, "the fold row takes a 44px tap");
    await more.click();
    assert.equal(await more.textContent(), "Show less");
    assert.equal(await more.getAttribute("aria-expanded"), "true");
    const open = await lineBox();
    assert.ok(Math.abs(open.height / open.line - 35) < 0.5, `open to all 35 lines: ${JSON.stringify(open)}`);
    await more.click();
    assert.equal(await more.textContent(), "Show all 35 lines");
    assert.equal(await answer.locator('.md-file[data-path="/tmp/notes.md"]').count(), 1, "a path the viewer opens is a link");
    // A long user message folds to 12 lines behind "Show all", and opens and folds again.
    const longPrompt = chat.locator(".chat-bubble.is-capped").filter({ hasText: "long prompt line 1" });
    assert.equal(await chat.locator(".chat-bubble.is-capped").count(), 1, "only the long message folds");
    const foldState = () => longPrompt.evaluate((bubble) => {
      const body = bubble.querySelector(".markdown");
      const button = bubble.querySelector(".chat-bubble-more");
      const line = parseFloat(getComputedStyle(body).lineHeight);
      return { clipped: body.scrollHeight > body.clientHeight + 1, lines: Math.round(body.clientHeight / line),
        label: button.textContent, expanded: button.getAttribute("aria-expanded"), height: button.getBoundingClientRect().height };
    });
    const shut = await foldState();
    assert.deepEqual({ clipped: shut.clipped, lines: shut.lines, label: shut.label, expanded: shut.expanded },
      { clipped: true, lines: 12, label: "Show all", expanded: "false" }, "folded to 12 lines");
    assert.ok(shut.height >= 44, `Show all is a 44px target: ${shut.height}`);
    await longPrompt.locator(".chat-bubble-more").click();
    const opened = await foldState();
    assert.deepEqual({ clipped: opened.clipped, label: opened.label, expanded: opened.expanded },
      { clipped: false, label: "Show less", expanded: "true" }, "Show all shows every line");
    await longPrompt.locator(".chat-bubble-more").click();
    assert.equal((await foldState()).clipped, true, "Show less folds it again");

    // Work sits under one header, open once the turn has settled; the header folds it and opens it again.
    const block = answer.locator(".work-block");
    assert.match(await block.locator(".work-block-head").textContent(), /Worked for 7s.*1 command/u);
    assert.equal(await block.locator(".work-block-head").getAttribute("aria-expanded"), "true");
    await block.locator(".work-block-head").click();
    assert.equal(await block.locator(".work-block-head").getAttribute("aria-expanded"), "false");
    await block.locator(".work-block-head").click();
    assert.equal(await block.locator(".work-block-head").getAttribute("aria-expanded"), "true");
    // One row per call, each opening on its own. The subagent's row reads as
    // its description; its tool's name is in the title and the opened detail.
    const task = block.locator(".work-row", { hasText: "Explore the step folder" });
    assert.equal(await task.locator(".work-row-name").count(), 0);
    assert.equal(await task.locator(".work-row-head").getAttribute("title"), "Task · Explore the step folder");
    assert.equal(await block.locator(".work-row-head", { hasText: "ls step-69" }).getAttribute("title"), "Bash · ls step-69");
    await task.locator(".work-row-head").click();
    assert.equal(await task.locator(".work-row-tool").textContent(), "Task");
    assert.equal(await block.locator(".work-row-detail").count(), 1, "only the row opened shows its detail");
    if (mobile) assert.ok((await task.locator(".work-row-head").boundingBox()).height >= 44, "a row takes a 44px tap");
    await task.locator(".work-row-head").click();
    await block.locator(".work-row-head", { hasText: "ls step-69" }).click();
    await block.locator(".chat-tool-more").click();
    await page.waitForFunction(() => [...document.querySelectorAll(".chat-tool-output pre")].some((pre) => pre.textContent.endsWith("end of output")));

    // The draft typed in the chat stays in the shared composer.
    await page.locator("#terminal-input").fill("draft kept across lenses");
    await page.waitForTimeout(200);
    // Up the conversation, the earlier page goes on top.
    await scroller.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event("scroll")); });
    await page.waitForFunction(() => [...document.querySelectorAll('.chat-pane[data-pane-id="w1:p1"] .chat-bubble')].some((bubble) => bubble.textContent.trim() === "prompt 0"));
    assert.equal(await chat.locator(".chat-endcap").isVisible(), true, "the beginning is marked once it is reached");
    assert.equal(await chat.locator(".chat-turn-user").count(), 70, "each prompt once");
    await scroller.evaluate((node) => { node.scrollTop = 700; node.dispatchEvent(new Event("scroll")); });
    await page.waitForTimeout(100);
    const chatScroll = await scroller.evaluate((node) => node.scrollTop);

    // Switching both ways: nothing attaches, detaches or watches the screen again.
    const framesBefore = frames.length;
    const ptysBefore = ptys.length;
    const readsBefore = reads.length;
    assert.deepEqual(scrollBottoms, [], "loading the page scrolls nothing");
    await showLens(page, "terminal");
    assert.equal(await lens(), "terminal");
    assert.equal(await page.locator("#terminal-xterm").isVisible(), true);
    await expectScrollBottoms(["w1:p1"], "going from the chat to the terminal shows its newest output");
    assert.equal(await chat.isVisible(), false);
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#terminal-input").inputValue(), "draft kept across lenses");
    await showLens(page, "chat");
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#terminal-input").inputValue(), "draft kept across lenses");
    assert.equal(await scroller.evaluate((node) => node.scrollTop), chatScroll, "the chat keeps its place");
    // Mod+J from the composer switches too.
    await page.locator("#terminal-input").focus();
    await page.keyboard.press("Control+j");
    assert.equal(await lens(), "terminal");
    await page.keyboard.press("Control+j");
    assert.equal(await lens(), "chat");
    await page.waitForTimeout(300);
    await expectScrollBottoms(["w1:p1", "w1:p1"], "only a switch from the chat asks, never one back to it");
    // a request that fails is asked once more a moment later
    failScrollBottoms = 1;
    await page.keyboard.press("Control+j");
    assert.equal(await lens(), "terminal");
    await expectScrollBottoms(["w1:p1", "w1:p1", "w1:p1", "w1:p1"], "a failed jump to the newest output was not tried again");
    await page.keyboard.press("Control+j");
    assert.equal(await lens(), "chat");
    await page.waitForTimeout(300);
    assert.deepEqual(typesSince(framesBefore, ["attach", "detach", "watch", "unwatch", "take-over"]), [], "no terminal traffic on a switch");
    assert.equal(ptys.length, ptysBefore, "the terminal stayed attached");
    // Only the chat's own watch follows it on and off screen; a read on its
    // return asks only from where the chat holds (`since`), with If-None-Match
    // once it has an answer for that, so an unchanged conversation costs a 304.
    assert.ok(typesSince(framesBefore, ["watch-conversation", "unwatch-conversation"]).length >= 2);
    const returnReads = reads.slice(readsBefore);
    assert.ok(returnReads.every((read) => /since=/u.test(read.url)), "the chat is not read again from scratch");
    assert.ok(returnReads.slice(1).every((read) => read.ifNoneMatch), "a read again asks If-None-Match");

    // The window resized twice while the chat is up: the hidden terminal asks
    // for no size then, and for its new size once when it is shown again.
    const size = page.viewportSize();
    const resizesBefore = frames.length;
    await page.setViewportSize({ width: size.width - 60, height: size.height - 80 });
    await page.waitForTimeout(250);
    await page.setViewportSize({ width: size.width - 120, height: size.height - 160 });
    await page.waitForTimeout(600);
    assert.deepEqual(typesSince(resizesBefore, ["resize"]), [], "a hidden terminal asks for no size");
    await showLens(page, "terminal");
    await page.waitForTimeout(600);
    assert.equal(typesSince(resizesBefore, ["resize"]).length, 1, "shown again, it fits once");
    await showLens(page, "chat");
    await page.setViewportSize(size);
    await page.waitForTimeout(600);

    // A send from the chat goes the usual way; an append shows without a reload.
    await page.locator("#terminal-input").fill("hello from chat");
    await page.locator(".send-button").click();
    await page.waitForFunction(() => document.querySelector("#terminal-input").value === "");
    assert.deepEqual(sentTexts.at(-1), { paneId: "w1:p1", text: "hello from chat" });
    await appendFile(transcript, jsonl([
      { type: "user", uuid: "u70", parentUuid: null, timestamp: at(70), message: { role: "user", content: "hello from chat" } },
      { type: "assistant", timestamp: at(70, 4), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "New answer arrived." }] } },
    ]));
    await page.waitForFunction(() => document.querySelector('.chat-pane[data-pane-id="w1:p1"]')?.textContent.includes("New answer arrived."));

    // "View in terminal" on a command row switches lens.
    await chat.locator('[data-action="view-terminal"]').first().click();
    assert.equal(await lens(), "terminal");

    // A pane with neither Claude nor Codex: only the terminal, and the switch says why.
    if (mobile) await page.locator("[aria-label='Open sidebar']").first().click();
    // p2 shares a split session with p1: its row is in the session's pane list.
    const paneList = page.locator('.tab-group:has(.pane-button[data-pane-id="w1:p2"]) .split-disclosure');
    if (await paneList.getAttribute("aria-expanded") === "false") await paneList.click();
    await page.locator('.pane-button[data-pane-id="w1:p2"]').click();
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "true");
    assert.equal(await lens(), "terminal");
    assert.equal(await page.locator("#lens-chat").getAttribute("title"), "Chat is only for Claude Code, Codex, OpenCode, Kiro, Antigravity and Pi panes.");
    // A phone's menu leaves Chat out of its list instead.
    if (mobile) assert.equal(await page.locator('#header-more [data-action="lens-chat"]').count(), 0, "no Chat item for a pane without a chat");
    else await page.locator("#lens-chat").click({ force: true });
    assert.equal(await lens(), "terminal");

    // The last lens is remembered per pane.
    scrollBottoms.length = 0;
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await shows("ready terminal");
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    assert.equal(await lens(), "terminal", "the lens chosen last for the pane comes back");
    await page.waitForFunction(() => document.querySelector("#terminal-xterm").dataset.terminalRenderer === "webgl", null, { timeout: 5_000 });
    await page.waitForTimeout(300);
    assert.deepEqual(scrollBottoms, [], "a page loaded in the terminal lens scrolls nothing");
    // On a wide window each lens button shows its icon and word on one line,
    // centred on each other.
    if (!mobile) {
      const offsets = await page.evaluate(() => [...document.querySelectorAll("#lens-switch button")].map((button) => {
        const icon = button.querySelector(".lens-icon").getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(button.querySelector(".lens-label"));
        const text = range.getBoundingClientRect();
        return Math.abs((icon.top + icon.height / 2) - (text.top + text.height / 2));
      }));
      assert.ok(offsets.every((offset) => offset <= 1), `icon and word centred on each other: ${offsets}`);
    }

    // Five minutes in the chat lets the terminal go; back in Terminal it attaches again.
    const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await page.clock.install();
    await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
    await shows("ready terminal");
    await page.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
    await showLens(page, "chat");
    const parkFrom = frames.length;
    await page.clock.fastForward(4 * 60_000);
    await settle(300);
    assert.deepEqual(typesSince(parkFrom, ["detach"]), [], "the terminal stays attached before five minutes");
    await page.clock.fastForward(60_000 + 1_000);
    await settle(300);
    assert.deepEqual(typesSince(parkFrom, ["detach"]), ["detach"], "after five minutes in the chat the terminal is let go");
    const returnFrom = frames.length;
    await showLens(page, "terminal");
    await page.clock.fastForward(1_000);
    await settle(300);
    assert.deepEqual(typesSince(returnFrom, ["attach"]), ["attach"], "back in Terminal it attaches again");
    await shows("ready terminal");

    // A message the transcript does not take: dimmed at once, a clock after
    // 5 s, gone after a minute.
    await showLens(page, "chat");
    await page.locator("#terminal-input").fill("waiting for the transcript");
    await page.locator(".send-button").click();
    await settle(300);
    const waiting = () => page.evaluate(() => {
      const bubble = [...document.querySelectorAll('.chat-pane[data-pane-id="w1:p1"] .chat-turn-user.is-pending')]
        .find((item) => item.textContent.includes("waiting for the transcript"));
      return bubble ? { clock: Boolean(bubble.querySelector(".chat-pending-clock")), opacity: Number(getComputedStyle(bubble.querySelector(".chat-bubble")).opacity) } : null;
    });
    const sent = await waiting();
    assert.ok(sent && !sent.clock && sent.opacity < 1, `dimmed, no clock yet: ${JSON.stringify(sent)}`);
    await page.clock.fastForward(5_000);
    await settle(300);
    assert.equal((await waiting())?.clock, true, "a clock after 5 s");
    await page.clock.fastForward(50_000);
    await settle(300);
    assert.notEqual(await waiting(), null, "still on its way before a minute");
    await page.clock.fastForward(6_000);
    await settle(300);
    assert.equal(await waiting(), null, "gone after a minute");
    assert.deepEqual(errors, []);
    console.log({ mobile, defaultLens: true, noReattachOnSwitch: true, fitOnce: true, draftKept: true, scrollKept: true, shortcut: true,
      olderPages: true, liveUpdate: true, send: true, unavailable: true, remembered: true, parked: true, longFolded: true, pendingClock: true });
    await context.close();
    // Settings → Chat → "Open panes in" overrides the device's default for a
    // pane never chosen for: Chat on a desktop, Terminal on a phone.
    {
      const wanted = mobile ? "terminal" : "chat";
      const preferred = await browser.newContext({ serviceWorkers: "block", hasTouch: mobile, isMobile: mobile,
        viewport: { width: mobile ? 390 : 1280, height: 844 } });
      await preferred.addInitScript((value) => localStorage.setItem("herdrbridge-open-panes-in", value), wanted);
      const other = await preferred.newPage();
      const otherErrors = [];
      other.on("pageerror", (error) => otherErrors.push(error.message));
      await other.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
      await waitForLensSwitch(other);
      await other.waitForFunction(() => document.querySelector("#lens-chat").getAttribute("aria-disabled") === "false");
      await other.waitForFunction((value) => document.querySelector(".terminal-stage").dataset.lens === value, wanted);
      assert.equal(await other.locator(".terminal-stage").getAttribute("data-lens"), wanted, "Open panes in sets the default lens");
      assert.deepEqual(otherErrors, []);
      await preferred.close();
    }
    // the next round reads the transcript as written by the first
    await writeFile(transcript, jsonl(Array.from({ length: 70 }, (_, n) => exchange(n)).flat()));
  }
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
