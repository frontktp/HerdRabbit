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
server.on("error", (error) => {
  process.stderr.write(`Could not open the Connect PC port: ${error.message}\n`);
  process.exit(1);
});
server.listen(options.port, options.host, () => {
  console.log(`AI accounts Connect PC port: http://${hostPort(options.host, options.port)}`);
  console.log(`Allowed: ${options.allow.join(", ")}. On that PC's page: ⋯ → Connect PC… → this address.`);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  });
}
