// Lets a browser check read what the app's terminals hold, whichever
// renderer draws them: the WebGL renderer draws rows on a canvas, so there is
// no row text in the page to read. probeTerminals(page or context) serves the
// app a copy of the xterm bundle whose Terminal remembers each one made, and
// window.__terminalText(selector) reads the rows on screen of the newest
// terminal inside `selector`, or null when it has none.
const WRAPPER = `import * as real from "/vendor/xterm.mjs?probe";
export * from "/vendor/xterm.mjs?probe";
const made = (window.__terminals ??= []);
export class Terminal extends real.Terminal { constructor(options) { super(options); made.push(this); } }
window.__terminalText = (selector) => {
  const root = document.querySelector(selector);
  const term = made.filter((item) => item.element?.isConnected && root?.contains(item.element)).at(-1);
  if (!term) return null;
  const buffer = term.buffer.active;
  const rows = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + term.rows; y += 1) rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return rows.join("\\n");
};
`;

export async function probeTerminals(target) {
  await target.route(/\/vendor\/xterm\.mjs(?:\?.*)?$/u, async (route) => {
    if (new URL(route.request().url()).searchParams.has("probe")) { await route.continue(); return; }
    await route.fulfill({ contentType: "text/javascript", body: WRAPPER });
  });
}

// Waits until the newest terminal inside `selector` holds `text` on screen.
export function terminalHolds(page, selector, text, options) {
  return page.waitForFunction(([where, wanted]) => window.__terminalText?.(where)?.includes(wanted), [selector, text], options);
}

// What draws the terminal at `selector` (the element given the renderer): "webgl" or "dom".
export function terminalRenderer(page, selector) {
  return page.evaluate((where) => document.querySelector(where)?.dataset.terminalRenderer ?? null, selector);
}
