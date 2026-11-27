import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';

const here = path.dirname(fileURLToPath(import.meta.url));

declare module 'vitest' {
  export interface ProvidedContext {
    site: { url: string; user: string; password: string };
  }
}

async function credentials(url: string): Promise<{ user: string; password: string } | null> {
  try {
    const response = await fetch(`${url}/wp-json/dropwp-test/v1/password`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    return (await response.json()) as { user: string; password: string };
  } catch {
    return null;
  }
}

/**
 * Starts a local WordPress site for the acceptance tests (WordPress Playground, no Docker).
 * Set DROPWP_TEST_SITE to the address of one that is already running (`npm run test:site`) to skip the wait.
 */
export default async function setup(project: TestProject) {
  let url = process.env.DROPWP_TEST_SITE?.replace(/\/+$/, '');
  let child: ChildProcess | null = null;
  if (!url) {
    const port = process.env.DROPWP_TEST_PORT ?? '9472';
    url = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [path.join(here, 'site', 'start.mjs'), port], { stdio: 'ignore' });
  }
  let found = await credentials(url);
  for (let i = 0; !found && i < 120; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    found = await credentials(url);
  }
  if (!found) {
    child?.kill('SIGTERM');
    throw new Error(`The test site at ${url} did not start.`);
  }
  project.provide('site', { url, ...found });
  return () => {
    child?.kill('SIGTERM');
  };
}
