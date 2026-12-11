import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { AiAccounts } from "./ai-accounts.mjs";
import { claudeAdapter, codexAdapter } from "./ai-account-adapters.mjs";
import { accountsDirectory, runningProcesses } from "./ai-accounts-cli.mjs";
import { AiUsage } from "./ai-usage.mjs";
import { DEFAULT_PEER_PORT } from "./link-protocol.mjs";
import { linkRoutes } from "./link-server.mjs";
import { createPeerServer } from "./peer-server.mjs";
import { PeerIdentity } from "./peer-identity.mjs";

// A Connect PC port with nothing behind it but AI accounts, for a PC that
// cannot run Herdr (Windows). A hub adds it like any other PC: its row shows
// no sessions, and its AI accounts dialog lists, saves, switches, removes and
// reads usage here. Signing in to a new account opens a terminal on the PC,
// which needs Herdr, so that is done with bin/ai-accounts.mjs add instead.
//
// Everything that keeps the port closed to anyone else is the full server's
// own (src/peer-server.mjs, src/peer-identity.mjs): only /api/link/, only
// from the addresses allowed, only under this PC's own address, no browsers.

export const ACCOUNTS_PEER_USAGE = `Usage: herdrabbit-accounts-peer --host <this PC's tailnet IP> --allow <hub IP>[,<hub IP>...] [--port ${DEFAULT_PEER_PORT}] [--name <tailnet name>] [--herdr]

Lets the HerdRabbit page of the PCs allowed show and switch this PC's AI
accounts (Connect PC on that page). With --herdr it also serves this PC's
Herdr sessions (Herdr for Windows): workspaces, tabs and terminals, which
lets that page run commands here. Each option may also come from the
environment: HERDR_WEB_PEER_HOST, HERDR_WEB_PEER_ADDRESSES, HERDR_WEB_PEER_PORT.`;

// What linkRoutes asks of Herdr. With no Herdr there are no sessions, and
// every other route finds no method and is refused.
export const NO_HERDR = Object.freeze({
  async snapshot() {
    return { herdr_sessions: [], workspaces: [], tabs: [], panes: [], agents: [] };
  },
});

function list(value) {
  return String(value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

export function parsePeerArguments(argv, env = process.env) {
  const options = {
    host: env.HERDR_WEB_PEER_HOST ?? null,
    port: env.HERDR_WEB_PEER_PORT ? Number(env.HERDR_WEB_PEER_PORT) : DEFAULT_PEER_PORT,
    allow: list(env.HERDR_WEB_PEER_ADDRESSES),
    names: [],
    herdr: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inline] = argv[index].split(/=(.*)/su);
    const value = () => inline ?? argv[(index += 1)];
    if (flag === "--host") options.host = value();
    else if (flag === "--port") options.port = Number(value());
    else if (flag === "--allow") options.allow = list(value());
    else if (flag === "--name") options.names.push(value());
    else if (flag === "--herdr") options.herdr = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${argv[index]}`);
  }
  if (options.help) return options;
  if (!options.host) throw new Error("--host is required: this PC's tailnet IP, so the port is not open on other networks.");
  if (["0.0.0.0", "::", ""].includes(options.host)) throw new Error("--host must be one address, not every address.");
  if (options.allow.length === 0) throw new Error("--allow is required: the tailnet IP of the PC whose page connects here.");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) throw new Error("--port must be 1-65535.");
  return options;
}

// Which CLI runs, by process: a switch asks before replacing a sign-in a
// running copy still uses, as the page does for Herdr panes.
export async function runningAgents(adapters, running = runningProcesses) {
  const found = [];
  for (const adapter of adapters) {
    for (const pid of await running(adapter.id)) found.push({ agent: adapter.id, paneId: `pid ${pid}`, label: null });
  }
  return found;
}

// node-pty on Windows starts only a full path ("herdr" alone is "File not
// found"), so the name is looked up once, as `where` would.
export async function windowsExecutable(name, platform = process.platform, where = whereFirst) {
  if (platform !== "win32") return name;
  return (await where(name)) ?? name;
}

function whereFirst(name) {
  return new Promise((done) => {
    execFile("where", [name], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      const first = String(stdout ?? "").split(/\r?\n/u).map((line) => line.trim()).find((line) => /\.(exe|com)$/iu.test(line));
      done(error && !first ? null : first ?? null);
    });
  });
}

// The real Herdr client and terminal attaches, loaded only when asked: they
// need Herdr installed and node-pty, which the accounts alone do not.
async function herdrBackend(env) {
  const [{ HerdrBridgeClient }, { AttachedClaudePanes }, { loadNodePty, nodePtySpawner }, { linkAttachSockets }, { readHerdrVersion }, { ConversationService }] = await Promise.all([
    import("./herdr-bridge-client.mjs"), import("./pane-attach.mjs"), import("./pane-attachments.mjs"), import("./link-attach.mjs"),
    import("./herdr-version.mjs"), import("./conversation/service.mjs"),
  ]);
  const binary = env.HERDR_BIN || await windowsExecutable("herdr");
  // Herdr is not running until someone opens it after a restart. Its PC then
  // shows no sessions rather than failing, so its AI accounts still answer.
  class HerdrWhenRunning extends HerdrBridgeClient {
    async snapshot() {
      try {
        return await super.snapshot();
      } catch {
        return NO_HERDR.snapshot();
      }
    }
  }
  const client = new HerdrWhenRunning({ binary, timeoutMs: 10_000, attachedPanes: new AttachedClaudePanes() });
  let version = null;
  void readHerdrVersion(binary).then((read) => { version = read; }, () => {});
  // Herdr 0.9.5 for Windows refuses `terminal attach` ("direct terminal
  // attach is not supported on Windows yet"). Without an attach the hub's
  // not_found keeps the panes mirrored, which is what it can do there.
  const pty = process.platform === "win32" ? null : await loadNodePty();
  const attach = pty
    ? linkAttachSockets({ terminalTarget: (paneId, timeoutMs) => client.terminalTarget(paneId, timeoutMs), spawnPty: nodePtySpawner(pty) })
    : null;
  // The panes' conversations, read from this PC's own transcripts as the
  // full server reads them: the hub's Chat lens shows them.
  const conversations = new ConversationService({ herdr: client });
  return { client, attach, conversations, herdrVersion: () => version };
}

export async function createAccountsPeer({ host, allow, names = [], herdr = false, env = process.env, running = runningProcesses, logger = console }) {
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  const adapters = [claudeAdapter, codexAdapter];
  const directory = accountsDirectory(env);
  const aiAccounts = new AiAccounts({
    directory,
    adapters,
    env,
    runningAgents: () => runningAgents(adapters, running),
    usage: new AiUsage({ directory: join(dirname(directory), "ai-usage"), env }),
  });
  const { client, attach, conversations = null, herdrVersion } = herdr ? await herdrBackend(env) : { client: NO_HERDR, attach: null, herdrVersion: () => null };
  return createPeerServer({
    peer: new PeerIdentity({ addresses: allow }),
    link: linkRoutes({ client, aiAccounts, attach, conversations, version, herdrVersion, serverName: hostname() }),
    attach,
    hostNames: () => [host, ...names],
    logger,
  });
}
