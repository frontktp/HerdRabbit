import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";

// A folder a new tab may open in, and the folder a project works in. The hub
// and a connected PC both decide a project's folder by this one rule.

const MAX_FOLDER_LENGTH = 4096;
const CONTROL = /[\u0000-\u001f\u007f]/u;

// An absolute path on Linux or macOS (`/…`) or on Windows from its drive
// (`C:\…`, `C:/…`). A hub checks a connected PC's folders by this shape alone,
// without knowing which system that PC runs: the PC itself resolves and stats
// the folder (existingFolder) before Herdr gets it. A network share
// (`\\host\x`) is refused: reaching it signs that PC in to the host named.
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
function isAbsoluteShape(value) {
  // Two leading separators (`//host/x`, `/\host\x`) name a share on Windows,
  // and on Linux only `/host/x` spelled oddly. A request is resolved and
  // checked again here (requestedFolder), so a share never gets past.
  return (value.startsWith("/") && !/^[\\/]{2}/u.test(value)) || WINDOWS_ABSOLUTE.test(value);
}

// Absolute, at most 4096 characters, one line with no control characters. It
// reaches Herdr as one argument, never through a shell.
export function isFolder(value) {
  return typeof value === "string" && isAbsoluteShape(value) && value.length <= MAX_FOLDER_LENGTH && !CONTROL.test(value);
}

// `~`, `~/…`, or on Windows `~\…`: the home folder of the machine it is on.
function isHomeRequest(value) {
  return value === "~" || value.startsWith("~/") || value.startsWith("~\\");
}

// A folder a person may ask for: absolute, or the home folder of the machine
// it is on, by the same length and character rules.
export function isFolderRequest(value) {
  return typeof value === "string" && value.length <= MAX_FOLDER_LENGTH && !CONTROL.test(value) &&
    (isAbsoluteShape(value) || isHomeRequest(value));
}

// The absolute folder a request names on this machine: `~` expanded to
// `home`, then resolved by this system's own path rules (`pathApi`, the
// running system's unless a test passes `node:path`'s posix or win32).
export function requestedFolder(value, { home = homedir(), pathApi = nodePath } = {}) {
  if (!isFolderRequest(value)) throw invalidFolder();
  const folder = isHomeRequest(value) ? pathApi.resolve(home, value.slice(2)) : pathApi.resolve(value);
  if (!isFolder(folder)) throw invalidFolder();
  return folder;
}

// Why a folder asked for cannot be used; `status` and `code` reach the page.
export class FolderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FolderError";
    this.status = 400;
    this.code = code;
  }
}

export const FOLDER_CODES = new Set(["invalid_folder", "folder_not_found", "not_a_folder", "protected_folder"]);

export const invalidFolder = () => new FolderError("invalid_folder", "Enter a folder as a full path, like /home/me/project, C:\\Users\\me\\project or ~/project.");

// A folder asked for, on this machine: `~` expanded to `home`, resolved, and
// an existing directory here. The path answered is absolute (isFolder).
// `guard` is the Files tab's protected paths (src/protected-paths.mjs): a
// folder the Files tab will not open is not one a new tab opens in either.
export async function existingFolder(value, { home = homedir(), guard = null } = {}) {
  const folder = requestedFolder(value, { home });
  let stats;
  try {
    stats = await stat(folder);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes(error?.code)) {
      throw new FolderError("folder_not_found", `There is no folder ${value} on that machine.`);
    }
    throw error;
  }
  if (!stats.isDirectory()) throw new FolderError("not_a_folder", `${value} is a file, not a folder.`);
  if (guard && (await guard.matcher())(await realpath(folder))) {
    throw new FolderError("protected_folder", `${value} holds sign-in keys or HerdRabbit's settings; choose another folder.`);
  }
  return folder;
}

// The folder a project works in, as the page shows a pane's: the first of its
// panes, in Herdr's order, that is in a folder. Null when none is. Herdr gives
// a project no folder of its own.
export function projectFolder(snapshot, workspaceId) {
  for (const pane of snapshot?.panes ?? []) {
    if (pane?.workspace_id !== workspaceId) continue;
    const folder = [pane.foreground_cwd, pane.cwd].find(isFolder);
    if (folder) return folder;
  }
  return null;
}
