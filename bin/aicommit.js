#!/usr/bin/env node

import chalk from 'chalk';

import { nodeSupported, MIN_NODE_VERSION } from '../src/runtime.js';
import { sanitizeTerminalText } from '../src/utils.js';
import { classifyError } from '../src/errors.js';
import { errorOutput, isJsonOutputRequested, successOutput } from '../src/output.js';

const mcpMode = process.argv[2] === 'mcp';
const jsonOutput = !mcpMode && isJsonOutputRequested();
if (jsonOutput || mcpMode) {
  // Keep stdout as a strict machine channel (one JSON object or JSON-RPC frames).
  // Existing progress UI remains useful diagnostics, redirected to stderr.
  console.log = console.error;
}

try {
  if (!nodeSupported())
    throw new Error(
      `AICommit requires Node.js >=${MIN_NODE_VERSION}; current version is ${process.versions.node}.`,
    );
  const { main } = await import('../src/main.js');
  const result = await main();
  if (jsonOutput) process.stdout.write(`${JSON.stringify(successOutput(result))}\n`);
} catch (err) {
  const classified = classifyError(err);
  if (!classified.reported) {
    console.error(
      '\n  ' + chalk.red(`✗ ${sanitizeTerminalText(classified.message || classified)}\n`),
    );
  }
  if (jsonOutput) process.stdout.write(`${JSON.stringify(errorOutput(classified))}\n`);
  process.exitCode = classified.exitCode;
}
