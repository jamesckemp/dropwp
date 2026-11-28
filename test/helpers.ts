import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inject } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CLI = path.join(here, '..', 'dist', 'cli.js');
export const FIXTURES = path.join(here, 'fixtures');

export const site = () => inject('site');

export interface FileResult {
  path: string;
  state: string;
  action: string;
  id: number | null;
  type: string | null;
  status: string | null;
  url: string | null;
  edit_url: string | null;
  warnings: { code: string; message: string }[];
  error: { code: string; message: string; line: number | null } | null;
}

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dropwp-test-')));

/** A fresh, empty folder. */
export function tmpFolder(name = 'folder'): string {
  const dir = path.join(scratch, `${name}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A name no other test uses, since every test shares one site. */
export const uniq = (name: string) => `${name}-${randomBytes(3).toString('hex')}`;

export function write(folder: string, rel: string, content: string | Buffer): void {
  const file = path.join(folder, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function baseEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('DROPWP_')) delete env[key];
  Object.assign(env, {
    DROPWP_CONFIG_DIR: path.join(scratch, 'config'),
    DROPWP_LOG_DIR: path.join(scratch, 'logs'),
    DROPWP_LAUNCH_AGENTS_DIR: path.join(scratch, 'agents'),
    DROPWP_KEYCHAIN_SERVICE: 'DropWP-test',
    DROPWP_NO_NOTIFY: '1',
    ...extra,
  });
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

/** The three variables that make every command work with no terminal, Keychain or prompt. */
export function credsEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const s = site();
  return baseEnv({ DROPWP_SITE: s.url, DROPWP_USER: s.user, DROPWP_APP_PASSWORD: s.password, ...extra });
}

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
  /** Parsed stdout, when it is JSON. */
  json: any;
  /** Results by path, when stdout is the per-file array. */
  files: Record<string, FileResult>;
}

/** Runs the CLI with no terminal attached. */
export function dropwp(cwd: string, args: string[], env: NodeJS.ProcessEnv = credsEnv()): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      let json: any = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        /* not JSON */
      }
      const list: FileResult[] = Array.isArray(json) ? json : Array.isArray(json?.files) ? json.files : [];
      resolve({ code: code ?? -1, stdout, stderr, json, files: Object.fromEntries(list.map((item) => [item.path, item])) });
    });
  });
}

export const sync = (cwd: string, ...args: string[]) => dropwp(cwd, ['sync', '--json', ...args]);
export const status = (cwd: string, ...args: string[]) => dropwp(cwd, ['status', '--json', ...args]);

/** Talks to the site directly, the way someone working in wp-admin would. */
export async function wp<T = any>(method: string, route: string, body?: unknown, query: Record<string, string | number> = {}): Promise<T> {
  const s = site();
  const params = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  const response = await fetch(`${s.url}/wp-json/${route}${params.size ? `?${params}` : ''}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${s.user}:${s.password}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as T;
  if (!response.ok) throw Object.assign(new Error(`${method} ${route}: ${response.status} ${JSON.stringify(data)}`), { status: response.status, data });
  return data;
}

export const getPost = (base: string, id: number) => wp(`GET`, `wp/v2/${base}/${id}`, undefined, { context: 'edit' });

/** Every post of a type with this slug, whatever its status (trashed posts get a different slug). */
export const bySlug = (base: string, slug: string) => wp<any[]>('GET', `wp/v2/${base}`, undefined, { slug, status: 'any', context: 'edit' });

/** A JPEG no other test has uploaded. `tagged` carries a capture date, a title and a description. */
export function jpeg(kind: 'plain' | 'tagged' = 'plain', seed: string = randomBytes(8).toString('hex')): Buffer {
  const source = fs.readFileSync(path.join(FIXTURES, `${kind}.jpg`));
  const data = Buffer.from(`dropwp-test ${seed}`);
  // A comment segment just before the image data changes the bytes without changing the picture or its metadata.
  const sos = source.indexOf(Buffer.from([0xff, 0xda]));
  const comment = Buffer.concat([Buffer.from([0xff, 0xfe, (data.length + 2) >> 8, (data.length + 2) & 0xff]), data]);
  return Buffer.concat([source.subarray(0, sos), comment, source.subarray(sos)]);
}

export const mediaSlug = (bytes: Buffer) => `dropwp-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`;

/** Attachments uploaded for these exact bytes. */
export const uploads = (bytes: Buffer) => wp<any[]>('GET', 'wp/v2/media', undefined, { slug: mediaSlug(bytes), context: 'edit' });

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, everyMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting.');
    await sleep(everyMs);
  }
}

/**
 * A proxy in front of the site that can lose a response: the request reaches WordPress and is carried out,
 * but the answer never arrives. This is the awkward kind of network failure.
 */
export async function flakyProxy() {
  const target = new URL(site().url);
  let writes = 0;
  let dropAt = 0;
  let refusals = 0;
  let refused = 0;
  const server = http.createServer((req, res) => {
    if (refusals > 0) {
      refusals -= 1;
      refused += 1;
      req.resume();
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ code: 'too_many_requests', message: 'Slow down' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
      if (isWrite) writes += 1;
      const lose = isWrite && writes === dropAt;
      const upstream = http.request(
        { host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
        (answer) => {
          const body: Buffer[] = [];
          answer.on('data', (chunk) => body.push(chunk));
          answer.on('end', () => {
            if (lose) return res.destroy();
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            res.end(Buffer.concat(body));
          });
        },
      );
      upstream.on('error', () => res.destroy());
      upstream.end(Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    /** Lose the answer to the nth write request from now. 0 turns failures off. */
    loseWrite(n: number) {
      writes = 0;
      dropAt = n;
    },
    /** Answer the next n requests with 429 Too Many Requests, as a rate-limiting host does. */
    refuse(n: number) {
      refusals = n;
      refused = 0;
    },
    get refused() {
      return refused;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A site that answers like WordPress but offers no Application Passwords. */
export async function siteWithoutAppPasswords() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'No passwords here', url: 'http://example.test', home: 'http://example.test', namespaces: ['wp/v2'], authentication: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Uploads an image the way wp-admin would, without DropWP's naming. */
export async function uploadMedia(bytes: Buffer, filename: string): Promise<any> {
  const s = site();
  const response = await fetch(`${s.url}/wp-json/wp/v2/media`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${s.user}:${s.password}`).toString('base64')}`,
      'Content-Type': 'image/jpeg',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
    body: bytes,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`upload: ${response.status} ${JSON.stringify(data)}`);
  return data;
}
