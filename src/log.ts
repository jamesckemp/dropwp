import fs from 'node:fs';
import path from 'node:path';
import type { FileResult } from './types.js';

/** The log kept in the folder itself: what DropWP changed on the site, and what went wrong. */
export const LOG_NAME = 'dropwp.log';

/** Past this size the oldest half is dropped. */
const MAX_BYTES = 512 * 1024;

export function folderLogPath(root: string): string {
  return path.join(root, LOG_NAME);
}

export function describeResult(result: FileResult): string {
  const detail = result.error ? ` (${result.error.code}: ${result.error.message})` : '';
  const verb = result.action === 'none' ? result.state : `${result.state} ${result.action}`;
  return `${verb} ${result.path}${result.url && result.action !== 'none' ? ` ${result.url}` : ''}${detail}`;
}

function lastLine(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, 4096);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer.toString('utf8').trimEnd().split('\n');
      return lines[lines.length - 1] ?? '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Appends lines to the folder's log. With `once`, a line that repeats the last one is skipped, so a site
 * that stays unreachable is logged when it goes down rather than on every retry. Never throws.
 */
export function appendFolderLog(root: string, lines: string[], once = false): void {
  if (lines.length === 0) return;
  const file = folderLogPath(root);
  try {
    if (once && lines.length === 1 && lastLine(file).replace(/^\S+ /, '') === lines[0]) return;
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
      const kept = fs.readFileSync(file, 'utf8').slice(-MAX_BYTES / 2);
      fs.writeFileSync(file, kept.slice(kept.indexOf('\n') + 1));
    }
    const stamp = new Date().toISOString();
    fs.appendFileSync(file, lines.map((line) => `${stamp} ${line}\n`).join(''));
  } catch {
    /* the log is a convenience: never let it stop a sync */
  }
}

const isProblem = (result: FileResult) => result.state === 'error' || result.state === 'conflict' || result.state === 'held';
const signature = (result: FileResult) => `${result.state} ${result.error?.code ?? ''} ${result.error?.message ?? ''}`;

/**
 * The lines one sync adds to the log: every change made to the site, and each problem the first time it
 * appears rather than on every retry. Problems already logged are remembered in `.dropwp/logged.json`.
 */
export function logLines(root: string, results: FileResult[], scoped: boolean): string[] {
  const file = path.join(root, '.dropwp', 'logged.json');
  let logged: Record<string, string> = {};
  try {
    logged = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
  } catch {
    /* nothing logged yet */
  }
  const lines: string[] = [];
  const next: Record<string, string> = scoped ? { ...logged } : {};
  for (const result of results) {
    if (result.state === 'synced' && result.action !== 'none') lines.push(describeResult(result));
    if (scoped) delete next[result.path];
    if (!isProblem(result)) continue;
    next[result.path] = signature(result);
    if (logged[result.path] !== signature(result)) lines.push(describeResult(result));
  }
  try {
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    /* best effort */
  }
  return lines;
}
