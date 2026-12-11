// Typing into a mirrored pane. A mirror has no terminal of its own to write
// to (the PC cannot attach it, as Herdr on Windows cannot), so what xterm
// would have written is turned into the two inputs every pane takes: plain
// text (`pane send-text`) and named keys (`pane send-keys`), in the order
// typed. A sequence with no name here (a mouse report, a focus report, a
// terminal's answer to a query) is dropped rather than typed as text.

const CONTROL_KEYS = new Map([
  ["\r", "enter"], ["\n", "ctrl+j"], ["\t", "tab"], ["\x7f", "backspace"], ["\b", "ctrl+h"], ["\x1b", "esc"],
]);

// CSI final bytes and `~` codes xterm sends for the keys herdr names.
const CSI_LETTERS = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const CSI_TILDES = {
  1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end",
  15: "f5", 17: "f6", 18: "f7", 19: "f8", 20: "f9", 21: "f10", 23: "f11", 24: "f12",
};

// xterm's modifier parameter: 1 + Shift 1, Alt 2, Ctrl 4, Meta 8.
function withModifiers(key, parameter) {
  const value = Number(parameter) - 1;
  if (!Number.isInteger(value) || value <= 0) return key;
  const parts = [];
  if (value & 4) parts.push("ctrl");
  if (value & 2) parts.push("alt");
  if (value & 1) parts.push("shift");
  if (value & 8) parts.push("meta");
  return [...parts, key].join("+");
}

// One key for an escape sequence starting at `data[index]` (an ESC), and how
// many characters it took. `key` is null for a sequence to drop.
function escapeKey(data, index) {
  const next = data[index + 1];
  if (next === undefined) return { key: "esc", length: 1 };
  if (next === "[") {
    // CSI: parameters, then one final byte from @ to ~.
    const match = /^\x1b\[([0-9;:<=>?]*)([\x20-\x2f]*)([\x40-\x7e])/u.exec(data.slice(index));
    if (!match) return { key: null, length: data.length - index };
    const [whole, parameters, , final] = match;
    const fields = parameters.split(";");
    if (final === "Z") return { key: "shift+tab", length: whole.length };
    if (final === "~") {
      const name = CSI_TILDES[fields[0]];
      return { key: name ? withModifiers(name, fields[1]) : null, length: whole.length };
    }
    // A key is `ESC [ A` or `ESC [ 1 ; 5 A`; anything else ending in one of
    // these letters is an answer, such as a cursor report `ESC [ 12 ; 5 R`.
    const name = CSI_LETTERS[final];
    if (name && (fields[0] === "" || fields[0] === "1") && fields.length <= 2) {
      return { key: withModifiers(name, fields[1]), length: whole.length };
    }
    return { key: null, length: whole.length };
  }
  if (next === "O") {
    // SS3: the arrows, Home/End and F1-F4 in application mode.
    const name = CSI_LETTERS[data[index + 2]];
    return { key: name ?? null, length: data[index + 2] === undefined ? 2 : 3 };
  }
  if (next === "]" || next === "P" || next === "_" || next === "^") {
    // OSC, DCS, APC, PM: a terminal's own answer, never typing. Up to ST or BEL.
    const rest = data.slice(index + 2);
    const end = rest.search(/\x07|\x1b\\/u);
    return { key: null, length: end < 0 ? data.length - index : 2 + end + (rest[end] === "\x07" ? 1 : 2) };
  }
  // Alt plus one key: ESC then that key.
  if (next === "\r") return { key: "alt+enter", length: 2 };
  if (next === "\x7f") return { key: "alt+backspace", length: 2 };
  if (/^[\x21-\x7e]$/u.test(next)) return { key: `alt+${next === "+" ? "plus" : next.toLowerCase()}`, length: 2 };
  return { key: "esc", length: 1 };
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// What one xterm write means: `{ text }` and `{ keys: [name] }` in order,
// neighbouring text joined.
export function mirrorInputParts(data) {
  const parts = [];
  const text = (value) => {
    if (!value) return;
    const last = parts.at(-1);
    if (last?.text !== undefined) last.text += value;
    else parts.push({ text: value });
  };
  const key = (name) => { if (name) parts.push({ keys: [name] }); };
  let index = 0;
  while (index < data.length) {
    if (data.startsWith(PASTE_START, index)) {
      // A paste is text as it is, its line breaks included.
      const end = data.indexOf(PASTE_END, index + PASTE_START.length);
      const stop = end < 0 ? data.length : end;
      text(data.slice(index + PASTE_START.length, stop).replace(/\r\n?/gu, "\n"));
      index = end < 0 ? data.length : end + PASTE_END.length;
      continue;
    }
    const char = data[index];
    if (char === "\x1b") {
      const { key: name, length } = escapeKey(data, index);
      key(name);
      index += length;
      continue;
    }
    if (CONTROL_KEYS.has(char)) {
      key(CONTROL_KEYS.get(char));
      index += 1;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      key(`ctrl+${String.fromCharCode(code + 96)}`);
      index += 1;
      continue;
    }
    if (code < 32 || code === 0) {
      index += 1;
      continue;
    }
    // Plain text, up to the next control character.
    let end = index + 1;
    while (end < data.length && data.charCodeAt(end) >= 32 && data[end] !== "\x7f") end += 1;
    text(data.slice(index, end));
    index = end;
  }
  return parts;
}

// Sends what is typed into mirrored pane `paneId` through `send` (the
// terminal socket's input, which keeps the order and joins plain text).
export function sendMirrorInput(send, paneId, data) {
  for (const part of mirrorInputParts(data)) {
    const sent = part.text !== undefined ? send({ paneId, text: part.text, submit: false }) : send({ paneId, keys: part.keys });
    Promise.resolve(sent).catch(() => {});
  }
}
