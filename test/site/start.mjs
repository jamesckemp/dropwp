#!/usr/bin/env node
// Starts the local WordPress test site (WordPress Playground, no Docker).
// Usage: node test/site/start.mjs [port]
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const port = process.argv[2] ?? process.env.DROPWP_TEST_PORT ?? '9471';

const child = spawn(
  process.execPath,
  [
    path.join(root, 'node_modules/@wp-playground/cli/wp-playground.js'),
    'server',
    `--port=${port}`,
    `--mount=${path.join(here, 'mu-plugins')}:/wordpress/wp-content/mu-plugins`,
    '--workers=2',
  ],
  { stdio: 'inherit' },
);
child.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
