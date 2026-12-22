#!/usr/bin/env node
// The command that `npx @burnalarm/check` runs.
import { main } from "./main.ts";

// Piping into a command that stops reading early, such as `head`, is fine.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

process.exitCode = await main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
