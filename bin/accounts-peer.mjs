#!/usr/bin/env node
// A Connect PC port that serves only AI accounts, for a PC without Herdr
// (Windows): see src/accounts-peer.mjs.
import { ACCOUNTS_PEER_USAGE, createAccountsPeer, parsePeerArguments } from "../src/accounts-peer.mjs";
import { hostPort } from "../src/config.mjs";

let options;
try {
  options = parsePeerArguments(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n\n${ACCOUNTS_PEER_USAGE}\n`);
  process.exit(2);
}
if (options.help) {
  process.stdout.write(`${ACCOUNTS_PEER_USAGE}\n`);
  process.exit(0);
}

const server = await createAccountsPeer(options);
// Started at boot, this often runs before Tailscale has its address (or while
// a copy being replaced still holds the port): keep trying instead of ending,
// since a scheduled task is not started again after it exits.
const RETRY_MS = 5_000;
const RETRIED = new Set(["EADDRNOTAVAIL", "EADDRINUSE", "EACCES"]);
let waiting = null;
server.on("error", (error) => {
  if (!server.listening && RETRIED.has(error.code)) {
    if (waiting !== error.code) process.stderr.write(`Waiting for http://${hostPort(options.host, options.port)} (${error.code}); trying every ${RETRY_MS / 1000}s.\n`);
    waiting = error.code;
    setTimeout(listen, RETRY_MS);
    return;
  }
  process.stderr.write(`Connect PC port failed: ${error.message}\n`);
  process.exit(1);
});
function listen() {
  server.listen(options.port, options.host);
}
server.on("listening", () => {
  console.log(`AI accounts Connect PC port: http://${hostPort(options.host, options.port)}`);
  console.log(`Allowed: ${options.allow.join(", ")}. On that PC's page: ⋯ → Connect PC… → this address.`);
});
listen();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  });
}
