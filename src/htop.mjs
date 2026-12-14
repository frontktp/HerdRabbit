// The htop lens's server side. A pane whose foreground program is htop is
// marked `htop: true` in the snapshot (src/pane-attach.mjs), the same look
// that finds a pane running wbs. Nothing else is here: the page reads the
// pane's screen through the output route every pane already has and takes
// htop's meters and process table apart itself (public/htop/htop-model.js).
// No process data is gathered on this machine.
import { basename } from "node:path";

// Whether a foreground process ({ argv }) is htop: its program is named htop,
// wherever it was run from (`htop`, `/usr/bin/htop`). A pane running
// `sudo htop` has htop among its foreground processes too.
export function runsHtop(processInfo) {
  const argv = Array.isArray(processInfo?.argv) ? processInfo.argv : [];
  return typeof argv[0] === "string" && basename(argv[0]) === "htop";
}
