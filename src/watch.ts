import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMac, isPaused } from './config.js';
import { describeResult, LOG_NAME } from './log.js';
import { sync } from './sync.js';
import { DropError, type FileResult } from './types.js';

/** How long the folder must be quiet before a pass starts. */
const QUIET_MS = 2000;
/** How soon to try again after a pass that could not reach the site or left files failing. */
const RETRY_MS = 60_000;

/** Errors that only a change to the file can fix, so retrying on a timer is pointless. */
const LOCAL_ERRORS = new Set([
  'invalid_front_matter',
  'invalid_value',
  'invalid_defaults',
  'invalid_name',
  'duplicate_slug',
  'missing_parent',
  'missing_image',
  'unsupported_image',
  'unreadable',
  'unknown_type',
  'slug_taken',
]);

/** How long to leave a site alone that is still rate-limiting after DropWP has waited and retried. */
const RATE_LIMITED_MS = 10 * 60_000;

/** How often the site is checked for changes made there, when nothing in the folder changes. */
const POLL_MS = Number(process.env.DROPWP_POLL_MS) || 60_000;

/** How often the service checks whether DropWP has been updated. */
const UPDATE_CHECK_MS = Number(process.env.DROPWP_UPDATE_CHECK_MS) || 60_000;

/** Changes whenever DropWP is updated or rebuilt, or removed. */
function installedStamp(): string {
  const dist = path.dirname(fileURLToPath(import.meta.url));
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dist, '..', 'package.json'), 'utf8')) as { version?: string };
    return `${pkg.version} ${fs.statSync(path.join(dist, 'cli.js')).mtimeMs} ${fs.statSync(path.join(dist, 'sync.js')).mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function notify(title: string, message: string): void {
  if (!isMac || process.env.DROPWP_NO_NOTIFY) return;
  const script = `display notification ${JSON.stringify(message)} with title "DropWP" subtitle ${JSON.stringify(title)}`;
  try {
    spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* notifications are best effort */
  }
}


/** `dropwp watch`: syncs at start and whenever the folder changes. Runs until stopped. */
export async function watch(root: string): Promise<never> {
  const name = path.basename(root);
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let again = false;
  let wasPaused = false;
  let unreachable = false;
  /** Problems already announced, so each one raises a single notification. */
  const announced = new Map<string, string>();

  const schedule = (delay: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void pass(), delay);
  };

  const pass = async () => {
    timer = null;
    if (running) {
      again = true;
      return;
    }
    if (!fs.existsSync(root)) {
      log(`The folder ${root} is missing. Nothing was changed on the site.`);
      process.exit(2);
    }
    if (isPaused(root)) {
      if (!wasPaused) log('Paused. Run `dropwp resume` to start syncing again.');
      wasPaused = true;
      return;
    }
    if (wasPaused) log('Resumed.');
    wasPaused = false;
    running = true;
    try {
      const outcome = await sync({ root });
      for (const result of outcome.results) {
        if (result.action !== 'none' || result.state === 'error' || result.state === 'conflict' || result.state === 'held') log(describeResult(result));
      }

      const problems = outcome.results.filter((result) => result.state === 'error' || result.state === 'conflict' || result.state === 'held');
      const fresh = problems.filter((result) => announced.get(result.path) !== result.state);
      for (const path_ of [...announced.keys()]) if (!problems.some((result) => result.path === path_)) announced.delete(path_);
      for (const result of problems) announced.set(result.path, result.state);
      if (fresh.length > 0) {
        const count = (state: string, label: string) => {
          const n = fresh.filter((result) => result.state === state).length;
          return n ? `${n} ${label}${n === 1 ? '' : 's'}` : null;
        };
        const summary = [count('conflict', 'conflict'), count('error', 'error'), count('held', 'held deletion')].filter(Boolean).join(', ');
        notify(name, fresh.length === 1 ? `${fresh[0]!.path}: ${fresh[0]!.error?.message ?? fresh[0]!.warnings[0]?.message ?? fresh[0]!.state}` : `${summary}. Run \`dropwp status\` to see them.`);
      }

      if (outcome.fatal) {
        log(`Stopped: ${outcome.fatal.message}`);
        if (!unreachable) notify(name, outcome.fatal.message);
        unreachable = true;
        // Still rate-limited after waiting: leave the site alone for longer.
        schedule(outcome.fatal.code === 'rate_limited' ? RATE_LIMITED_MS : RETRY_MS);
      } else {
        unreachable = false;
        const siteErrors = problems.some((result) => result.state === 'error' && !LOCAL_ERRORS.has(result.error?.code ?? ''));
        if (outcome.retry) schedule(QUIET_MS);
        else if (siteErrors) schedule(RETRY_MS);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`Stopped: ${message}`);
      if (!unreachable) notify(name, message);
      unreachable = true;
      schedule(error instanceof DropError && error.code === 'busy' ? QUIET_MS : RETRY_MS);
    } finally {
      running = false;
      if (again) {
        again = false;
        schedule(QUIET_MS);
      }
      // Nothing else due: look at the site again later, for changes made there.
      if (!timer) schedule(POLL_MS);
    }
  };

  const relevant = (file: string | null) => {
    if (!file) return true;
    const rel = file.split(path.sep).join('/');
    if (rel === '.dropwp/paused') return true;
    if (rel === LOG_NAME) return false;
    if (rel.startsWith('.dropwp/') || rel === '.dropwp') return false;
    return !rel.split('/').some((part) => part === '.DS_Store' || part === '.git');
  };

  fs.watch(root, { recursive: true }, (_event, file) => {
    if (relevant(typeof file === 'string' ? file : null)) schedule(QUIET_MS);
  });

  // Under the background service, stop when DropWP itself is updated: launchd starts the new version.
  if (process.env.DROPWP_SERVICE) {
    const installed = installedStamp();
    setInterval(() => {
      if (running || installedStamp() === installed) return;
      log('DropWP was updated. Restarting with the new version.');
      process.exit(0);
    }, UPDATE_CHECK_MS).unref();
  }

  log(`Watching ${root}`);
  await pass();
  return new Promise<never>(() => {});
}
