#!/usr/bin/env node
// Switch saved AI CLI sign-ins from a terminal, without Herdr: see
// src/ai-accounts-cli.mjs and "AI accounts from a terminal" in docs/guide.md.
import { CliError, main } from "../src/ai-accounts-cli.mjs";

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // AiAccounts' refusals are written for people; anything else is a bug
  const known = error instanceof CliError || typeof error?.code === "string" || error?.name === "AiUsageError";
  process.stderr.write(`${known ? error.message : error?.stack ?? error}\n`);
  process.exitCode = 1;
}
