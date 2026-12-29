#!/usr/bin/env node
import { runCli } from './index.js';

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
