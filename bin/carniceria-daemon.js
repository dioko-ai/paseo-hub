#!/usr/bin/env node

import { runDaemonCommandLine } from "../dist/host-daemon/cli.js";

try {
  await runDaemonCommandLine(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Daemon command failed"}\n`);
  process.exitCode = 1;
}
