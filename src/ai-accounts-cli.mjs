import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AiAccounts } from "./ai-accounts.mjs";
import { agyAdapter, claudeAdapter, codexAdapter, kiroAdapter } from "./ai-account-adapters.mjs";
import { AiUsage } from "./ai-usage.mjs";

// The AI accounts dialog without Herdr or the page: the same saved sign-ins,
// switched from a terminal. This is how a PC that cannot run Herdr (Windows)
// still swaps Claude Code accounts without signing in again.

const ADAPTERS = Object.freeze({ claude: claudeAdapter, codex: codexAdapter, agy: agyAdapter, kiro: kiroAdapter });
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export const USAGE = `Usage: herdrabbit-accounts [--cli <name>] <command>

Commands:
  list                 Saved accounts and the one signed in now (default)
  save                 Save the account signed in now
  add                  Sign in to another account apart from this one, then save it
  switch <account> [--force]
                       Sign in as a saved account; saves the current one first
  remove <account>     Forget a saved copy (signs nothing out)
  usage                How much of its limits the signed-in account has used

<account> is a number from "list", an email, or an account id.
--cli is claude (default), codex, agy or kiro (Linux only).
Saved sign-ins live in ~/.config/herdr-bridge/ai-accounts, the folder the
HerdRabbit page uses, or HERDR_WEB_AI_ACCOUNTS_DIR.`;

export class CliError extends Error {}

export function accountsDirectory(env) {
  return env.HERDR_WEB_AI_ACCOUNTS_DIR
    ? resolve(env.HERDR_WEB_AI_ACCOUNTS_DIR)
    : join(env.HOME || env.USERPROFILE || homedir(), ".config", "herdr-bridge", "ai-accounts");
}

export function parseArguments(argv) {
  const options = { cli: "claude", force: false, help: false };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--cli") {
      options.cli = argv[index + 1];
      index += 1;
    } else if (argument.startsWith("--cli=")) options.cli = argument.slice("--cli=".length);
    else if (argument === "--force" || argument === "-f") options.force = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument.startsWith("-")) throw new CliError(`Unknown option ${argument}`);
    else rest.push(argument);
  }
  if (!Object.hasOwn(ADAPTERS, options.cli ?? "")) throw new CliError(`Unknown CLI "${options.cli}". Use claude, codex, agy or kiro.`);
  const [command = "list", target, ...extra] = rest;
  if (extra.length > 0) throw new CliError(`Too many arguments: ${extra.join(" ")}`);
  return { ...options, command, target };
}

// The CLI's own process names. The page asks Herdr which panes run an agent;
// here the process list is all there is, so any copy counts, Herdr's or not.
const PROCESS_NAMES = Object.freeze({
  claude: { win32: "claude.exe", other: "claude" },
  codex: { win32: "codex.exe", other: "codex" },
  agy: { win32: "agy.exe", other: "agy" },
  kiro: { win32: "kiro-cli.exe", other: "kiro-cli" },
});

function execText(command, args) {
  return new Promise((done) => {
    execFile(command, args, { windowsHide: true, timeout: 10_000 }, (error, stdout) => done(error && !stdout ? "" : String(stdout)));
  });
}

export function runningProcessesFromTasklist(output) {
  return String(output).split(/\r?\n/u)
    .map((line) => /^"([^"]+)","(\d+)"/u.exec(line.trim()))
    .filter(Boolean)
    .map((match) => Number(match[2]));
}

export async function runningProcesses(cli, platform = process.platform) {
  const names = PROCESS_NAMES[cli];
  if (platform === "win32") {
    return runningProcessesFromTasklist(await execText("tasklist", ["/FO", "CSV", "/NH", "/FI", `IMAGENAME eq ${names.win32}`]));
  }
  return (await execText("pgrep", ["-x", names.other])).split(/\s+/u).filter(Boolean).map(Number)
    .filter((pid) => pid !== process.pid);
}

// The sign-in runs in this terminal, in the empty directory AiAccounts made
// for it, so the live account's tokens are never touched (signing in where
// they live would revoke them).
export function runLogin(adapter, directory, env) {
  const childEnv = { ...env, [adapter.homeEnv]: directory };
  for (const name of adapter.loginUnsetEnv ?? []) delete childEnv[name];
  const [command, ...args] = adapter.loginCommand;
  return new Promise((done, fail) => {
    // npm installs codex as a .cmd shim, which only a shell starts on Windows.
    const child = spawn(command, args, { env: childEnv, stdio: "inherit", shell: process.platform === "win32" });
    child.on("error", (error) => fail(new CliError(error.code === "ENOENT" ? `${command} is not installed` : error.message)));
    child.on("exit", (code) => done(code ?? 1));
  });
}

function describe(account) {
  return [account.email ?? "(no email)", account.organization ? `· ${account.organization}` : null, account.plan ? `· ${account.plan}` : null]
    .filter(Boolean).join(" ");
}

function expiryNote(account, now) {
  if (!Number.isFinite(account.refreshExpiresAt)) return null;
  const left = account.refreshExpiresAt - now;
  if (left <= 0) return "sign-in expired; sign in again with add";
  if (left <= WEEK_MS) return `sign-in ends ${new Date(account.refreshExpiresAt).toLocaleDateString()}; sign in again soon`;
  return null;
}

function pickAccount(accounts, target, label) {
  if (!target) throw new CliError(`Say which ${label} account: a number from list, an email, or an id.`);
  const ordered = sortedAccounts(accounts);
  const byNumber = /^\d+$/u.test(target) ? ordered[Number(target) - 1] : undefined;
  if (byNumber) return byNumber;
  const byId = ordered.find((account) => account.id === target);
  if (byId) return byId;
  // one email can hold several accounts (one per organization)
  const byEmail = ordered.filter((account) => account.email?.toLowerCase() === target.toLowerCase());
  if (byEmail.length > 1) throw new CliError(`${target} has ${byEmail.length} saved ${label} accounts. Use the number from list.`);
  if (byEmail.length === 0) throw new CliError(`No saved ${label} account "${target}". Run list to see them.`);
  return byEmail[0];
}

function sortedAccounts(accounts) {
  return [...accounts].sort((a, b) => (a.email ?? "").localeCompare(b.email ?? "") || a.id.localeCompare(b.id));
}

export async function main(argv, {
  env = process.env,
  out = (line) => process.stdout.write(`${line}\n`),
  now = () => Date.now(),
  login = runLogin,
  running = runningProcesses,
  usageReaders,
} = {}) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    out(error.message);
    out(USAGE);
    return 2;
  }
  if (options.help || options.command === "help") {
    out(USAGE);
    return 0;
  }
  const adapter = ADAPTERS[options.cli];
  const directory = accountsDirectory(env);
  const accounts = new AiAccounts({
    directory,
    adapters: [adapter],
    env,
    // a switch refuses while the CLI runs unless --force, like the page's confirm
    runningAgents: async () => (await running(adapter.id)).map((pid) => ({ agent: adapter.id, paneId: `pid ${pid}`, label: null })),
    usage: new AiUsage({ directory: join(directory, "..", "ai-usage"), env, ...(usageReaders ? { readers: usageReaders } : {}) }),
  });

  const listed = async () => (await accounts.list()).clis[0];

  switch (options.command) {
    case "list": {
      const cli = await listed();
      out(`${cli.label}${cli.supported ? "" : ` (cannot switch: ${cli.reason})`}`);
      if (cli.supported && cli.reason) out(`  Note: ${cli.reason}`);
      const ordered = sortedAccounts(cli.accounts);
      ordered.forEach((account, index) => {
        const note = expiryNote(account, now());
        out(`  ${account.active ? "*" : " "} ${index + 1}  ${describe(account)}${account.active ? "  (signed in)" : ""}${note ? `  [${note}]` : ""}`);
      });
      if (cli.current && !cli.current.id) out(`  * -  ${describe(cli.current)}  (signed in, not saved yet: run save)`);
      if (!cli.current && ordered.length === 0) out("  Nothing signed in and nothing saved.");
      else if (!cli.current) out("  Nothing signed in now.");
      return 0;
    }
    case "save": {
      const { account } = await accounts.saveCurrent(adapter.id);
      out(`Saved ${describe(account)}.`);
      return 0;
    }
    case "add": {
      const started = await accounts.startLogin(adapter.id);
      const loginDirectory = join(directory, "staging", adapter.id, started.loginId);
      out(`Signing in to another ${adapter.label} account. The one signed in now is not touched.`);
      try {
        await login(adapter, loginDirectory, env);
        const { account } = await accounts.finishLogin(adapter.id, started.loginId);
        out(`Saved ${describe(account)}.${account.active ? "" : ` Switch to it with: switch ${account.email ?? account.id}`}`);
        return 0;
      } catch (error) {
        await accounts.cancelLogin(adapter.id, started.loginId).catch(() => {});
        throw error;
      }
    }
    case "switch": {
      const target = pickAccount((await listed()).accounts, options.target, adapter.label);
      try {
        const result = await accounts.switch(adapter.id, target.id, { confirmRunning: options.force });
        out(result.changed
          ? `Now signed in as ${describe(result.account)}. ${adapter.label} sessions started before this keep the old account until restarted.`
          : `Already signed in as ${describe(result.account)}.`);
        return 0;
      } catch (error) {
        if (error.code !== "agents_running") throw error;
        out(`${adapter.label} is running (${error.details.panes.map((pane) => pane.paneId).join(", ")}).`);
        out("Those keep the old account and may write it back when they refresh their sign-in.");
        out("Close them first, or run again with --force and restart them right after.");
        return 3;
      }
    }
    case "remove": {
      const target = pickAccount((await listed()).accounts, options.target, adapter.label);
      await accounts.remove(adapter.id, target.id);
      out(`Removed the saved copy of ${describe(target)}. It is still signed in wherever else it was.`);
      return 0;
    }
    case "usage": {
      const usage = await accounts.readUsage(adapter.id, { refresh: true });
      for (const meter of usage.meters) {
        const resets = meter.resetsAt ? new Date(meter.resetsAt).toLocaleString() : meter.resetsText;
        out(`${meter.label}: ${meter.usedPercent}% used${resets ? ` · resets ${resets}` : ""}${meter.detail ? ` · ${meter.detail}` : ""}`);
      }
      for (const note of usage.notes) out(note);
      return 0;
    }
    default:
      out(`Unknown command "${options.command}".`);
      out(USAGE);
      return 2;
  }
}
