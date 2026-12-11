import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { agyAdapter, claudeAdapter, codexAdapter, kiroAdapter } from "./ai-account-adapters.mjs";
import { dataPaths } from "./config.mjs";

// What the file browser never lists the inside of, opens, or hands out --
// here or over Connect PC. Sign-ins are changed in
// place (AI accounts) and never read out; these are the files that hold them.
//
//   - HerdRabbit's own settings: the password hash, push keys, connected PCs,
//     announcements and saved AI sign-ins, wherever the environment put them;
//   - ~/.ssh, ~/.gnupg, ~/.aws, ~/.azure, ~/.kube, ~/.password-store,
//     ~/.local/share/keyrings and ~/.config/{gh,gcloud,rclone};
//   - ~/.netrc, ~/.git-credentials, ~/.docker/config.json, ~/.npmrc, ~/.pypirc
//     and ~/.cargo/credentials(.toml);
//   - the AI CLIs' sign-ins, at the paths ai-account-adapters.mjs swaps them
//     at, and ~/.config/claude*.
//
// Every comparison is between real paths, so a symbolic link to a key is the
// key. A path is protected when it is one of the files, or inside one of the
// folders.

// The path rules of the system the guard runs on: Linux and macOS, or Windows,
// where HerdRabbit runs as the Connect PC port (src/accounts-peer.mjs).
const systemPath = () => (process.platform === "win32" ? win32 : posix);

const sharedFolders = (pathApi) => new Set(pathApi === win32
  ? [pathApi.resolve(tmpdir())].map((path) => path.toLowerCase())
  : ["/", "/tmp", "/var/tmp", posix.resolve(tmpdir())]);

// A folder of its own is protected whole; a settings file moved into a folder
// that holds other things (home, /tmp) is protected alone.
function ownFolder(folder, home, pathApi = posix) {
  const fold = (path) => (pathApi === win32 ? path.toLowerCase() : path);
  if (sharedFolders(pathApi).has(fold(folder)) || pathApi.dirname(folder) === folder) return false;
  return !(fold(home) === fold(folder) || fold(home).startsWith(fold(`${folder}${pathApi.sep}`)));
}

// The HerdRabbit data a machine without HerdRabbit's environment would have:
// the defaults under its home.
export function defaultDataPaths(home, pathApi = posix) {
  const settings = pathApi.join(home, ".config", "herdr-bridge");
  return {
    authFile: pathApi.join(settings, "auth.json"),
    serversFile: pathApi.join(settings, "servers.json"),
    announcementsFile: pathApi.join(settings, "announced.json"),
    aiAccountsDir: pathApi.join(settings, "ai-accounts"),
    pushFile: pathApi.join(settings, "push.json"),
  };
}

// The rules for one machine: `home` is its home folder, `env` its environment
// as far as the AI CLIs read it, and `data` where HerdRabbit keeps its own.
// `pathApi` is that machine's path rules (posix, or win32 on Windows).
export function credentialRules({ home, env = {}, pathApi = posix, data = defaultDataPaths(home, pathApi) }) {
  const root = pathApi.resolve(home);
  const at = (...parts) => pathApi.join(root, ...parts);
  const environment = { ...env, HOME: root };
  const trees = [at(".ssh"), at(".gnupg"), at(".aws"), at(".azure"), at(".kube"), at(".password-store"),
    at(".local", "share", "keyrings"), at(".config", "gh"), at(".config", "gcloud"), at(".config", "rclone"),
    at(".config", "herdr-bridge"), pathApi.resolve(data.aiAccountsDir)];
  const files = [at(".netrc"), at(".git-credentials"), at(".docker", "config.json"), at(".npmrc"), at(".pypirc"),
    at(".cargo", "credentials"), at(".cargo", "credentials.toml")];
  for (const file of [data.authFile, data.pushFile, data.serversFile, data.announcementsFile]) {
    const resolved = pathApi.resolve(file);
    files.push(resolved);
    if (ownFolder(pathApi.dirname(resolved), root, pathApi)) trees.push(pathApi.dirname(resolved));
  }
  const claude = claudeAdapter.locate(environment);
  const codex = codexAdapter.locate(environment);
  const kiroData = kiroAdapter.locate(environment).db;
  files.push(claude.credentials, claude.global, codex.auth, agyAdapter.locate(environment).token, kiroData);
  return {
    pathApi,
    trees: trees.map((path) => pathApi.resolve(path)),
    files: files.map((path) => pathApi.resolve(path)),
    // A name that starts this way, directly inside the folder: the Claude
    // configuration folders, ~/.claude.json's backups beside it, and Kiro's
    // database journal.
    prefixes: [
      { parent: at(".config"), prefix: "claude" },
      { parent: pathApi.dirname(pathApi.resolve(claude.global)), prefix: pathApi.basename(claude.global) },
      { parent: pathApi.dirname(pathApi.resolve(kiroData)), prefix: pathApi.basename(kiroData) },
    ],
  };
}

function allRulePaths(rules) {
  return [...rules.trees, ...rules.files, ...rules.prefixes.map((rule) => rule.parent)];
}

// Each rule's path as written and as it resolves, so a settings folder that is
// itself a link into dotfiles is matched by where it really is.
async function resolvedRules(rules, resolve) {
  const paths = allRulePaths(rules);
  const real = await resolve(paths);
  const asWrittenAndResolved = (path) => [...new Set([path, real.get(path) ?? path])];
  return {
    pathApi: rules.pathApi,
    trees: rules.trees.flatMap(asWrittenAndResolved),
    files: rules.files.flatMap(asWrittenAndResolved),
    prefixes: rules.prefixes.flatMap((rule) => asWrittenAndResolved(rule.parent).map((parent) => ({ parent, prefix: rule.prefix }))),
  };
}

// On Windows a path names the same file in any case and with either slash.
function matcher(rules) {
  const windows = rules.pathApi === win32;
  const sep = windows ? "\\" : "/";
  const fold = windows ? (path) => win32.normalize(path).toLowerCase() : (path) => path;
  const files = rules.files.map(fold);
  const trees = rules.trees.map(fold);
  const prefixes = rules.prefixes.map(({ parent, prefix }) => ({ parent: fold(parent), prefix: windows ? prefix.toLowerCase() : prefix }));
  return (raw) => {
    if (typeof raw !== "string") return false;
    const path = fold(raw);
    if (files.includes(path)) return true;
    if (trees.some((tree) => path === tree || path.startsWith(`${tree}${sep}`))) return true;
    return prefixes.some(({ parent, prefix }) => {
      if (!path.startsWith(`${parent}${sep}`)) return false;
      return path.slice(parent.length + 1).split(sep, 1)[0].startsWith(prefix);
    });
  };
}

// Builds a guard. `resolve` takes paths and answers a Map of their real paths,
// for paths that do not exist yet as far as they do.
export function protectedPaths(rules, resolve) {
  return {
    // A predicate over real paths. It resolves the rules when asked, so a key
    // folder made or turned into a link since is seen -- by whoever asks again
    // (the local guard asks on every request).
    async matcher() {
      return matcher(await resolvedRules(rules, resolve));
    },
  };
}

// A path that does not exist yet resolves through the part that does.
async function realOrNearest(path, pathApi = systemPath()) {
  try {
    return await realpath(path);
  } catch {
    const parent = pathApi.dirname(path);
    if (parent === path) return path;
    return pathApi.join(await realOrNearest(parent, pathApi), pathApi.basename(path));
  }
}

async function resolveLocal(paths) {
  const real = new Map();
  await Promise.all(paths.map(async (path) => real.set(path, await realOrNearest(path))));
  return real;
}

// This machine's guard, from its own environment. On Windows the home is the
// user profile (HOME is seldom set there).
export function localProtectedPaths({
  env = process.env, pathApi = systemPath(),
  home = (pathApi === win32 ? env.USERPROFILE : env.HOME) || homedir(), data = dataPaths(env),
} = {}) {
  return protectedPaths(credentialRules({ home, env, data, pathApi }), resolveLocal);
}

let shared = null;
export function defaultProtectedPaths() {
  shared ??= localProtectedPaths();
  return shared;
}

// Whether `path` -- existing or not -- is, or would land in, a protected path.
// The uploads folder is checked with this before anything is written there.
export async function isProtectedPath(guard, path) {
  const pathApi = systemPath();
  const real = await realOrNearest(pathApi.resolve(path), pathApi);
  return (await guard.matcher())(real);
}
