import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DropError, type Credentials, type FolderConfig } from './types.js';
import { readJson, sleep, writeFileAtomic } from './util.js';
import { normaliseSite } from './wp.js';

export const isMac = process.platform === 'darwin';

/** Where DropWP keeps its own files (the list of connected folders, service launchers). */
export function configDir(): string {
  if (process.env.DROPWP_CONFIG_DIR) return process.env.DROPWP_CONFIG_DIR;
  if (isMac) return path.join(os.homedir(), 'Library', 'Application Support', 'DropWP');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'dropwp');
}

export function logsDir(): string {
  if (process.env.DROPWP_LOG_DIR) return process.env.DROPWP_LOG_DIR;
  if (isMac) return path.join(os.homedir(), 'Library', 'Logs', 'DropWP');
  return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'dropwp');
}

export function dotDir(root: string): string {
  return path.join(root, '.dropwp');
}

export function loadFolderConfig(root: string): FolderConfig | null {
  const config = readJson<FolderConfig>(path.join(dotDir(root), 'config.json'));
  return config && config.site ? config : null;
}

export function saveFolderConfig(root: string, config: FolderConfig): void {
  writeFileAtomic(path.join(dotDir(root), 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}

// --- Connected folders -------------------------------------------------------

interface Registry {
  folders: { path: string; site: string }[];
}

function registryPath(): string {
  return path.join(configDir(), 'folders.json');
}

export function listFolders(): Registry['folders'] {
  return (readJson<Registry>(registryPath())?.folders ?? []).filter((entry) => fs.existsSync(dotDir(entry.path)));
}

export function registerFolder(root: string, site: string): void {
  const folders = listFolders().filter((entry) => entry.path !== root);
  folders.push({ path: root, site });
  writeFileAtomic(registryPath(), `${JSON.stringify({ folders }, null, 2)}\n`);
}

export function unregisterFolder(root: string): void {
  const folders = listFolders().filter((entry) => entry.path !== root);
  writeFileAtomic(registryPath(), `${JSON.stringify({ folders }, null, 2)}\n`);
}

function hasEnvCredentials(): boolean {
  return !!(process.env.DROPWP_SITE && process.env.DROPWP_USER && process.env.DROPWP_APP_PASSWORD);
}

/**
 * Finds the DropWP folder a command applies to: `--folder`, then `DROPWP_FOLDER`, then the folder
 * the command runs in (or a parent), then the only connected folder if there is exactly one.
 */
export function findRoot(explicit: string | undefined, cwd: string): string {
  const given = explicit ?? process.env.DROPWP_FOLDER;
  if (given) {
    const root = path.resolve(cwd, given);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new DropError('folder_missing', `The folder ${root} does not exist.`, 2);
    }
    return fs.realpathSync(root);
  }
  let dir = fs.realpathSync(cwd);
  for (;;) {
    if (['config.json', 'state.json', 'site.json'].some((name) => fs.existsSync(path.join(dotDir(dir), name)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (hasEnvCredentials()) return fs.realpathSync(cwd);
  const folders = listFolders();
  if (folders.length === 1) return folders[0]!.path;
  if (folders.length > 1) {
    throw new DropError(
      'which_folder',
      `Several folders are connected. Run this inside one of them or pass --folder: ${folders.map((f) => f.path).join(', ')}`,
      2,
    );
  }
  throw new DropError('not_connected', 'This is not a DropWP folder. Run `dropwp connect <site>` first, or cd into your folder.', 2);
}

// --- macOS Keychain ----------------------------------------------------------

function keychainService(): string {
  return process.env.DROPWP_KEYCHAIN_SERVICE ?? 'DropWP';
}

function keychainAccount(site: string, user: string): string {
  return `${user}@${new URL(site).host}${new URL(site).pathname.replace(/\/+$/, '')}`;
}

export function keychainGet(site: string, user: string): string | null {
  if (!isMac) return null;
  const result = spawnSync('security', ['find-generic-password', '-s', keychainService(), '-a', keychainAccount(site, user), '-w'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

export function keychainSet(site: string, user: string, password: string): void {
  const account = keychainAccount(site, user);
  const service = keychainService();
  const plain = /^[A-Za-z0-9]+$/.test(password) && !/["\\\n]/.test(account) && !/["\\\n]/.test(service);
  // Sent on stdin where possible, so the password never appears in the process list.
  const result = plain
    ? spawnSync('security', ['-i'], { input: `add-generic-password -U -s "${service}" -a "${account}" -w "${password}"\n`, encoding: 'utf8' })
    : spawnSync('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', password], { encoding: 'utf8' });
  if (result.status !== 0 || keychainGet(site, user) !== password) {
    throw new DropError('keychain_failed', `Could not save the password in the Keychain. ${(result.stderr ?? '').trim()}`.trim(), 2);
  }
}

export function keychainDelete(site: string, user: string): boolean {
  if (!isMac) return false;
  const result = spawnSync('security', ['delete-generic-password', '-s', keychainService(), '-a', keychainAccount(site, user)], { encoding: 'utf8' });
  return result.status === 0;
}

// --- Credentials -------------------------------------------------------------

/** Environment variables win, then the folder's config and the Keychain. Never prompts. */
export function resolveCredentials(root: string): Credentials {
  const config = loadFolderConfig(root);
  const site = process.env.DROPWP_SITE ?? config?.site;
  const user = process.env.DROPWP_USER ?? config?.user;
  if (!site || !user) {
    throw new DropError('not_connected', 'This folder is not connected to a site. Run `dropwp connect <site>` first.', 2);
  }
  const normalised = normaliseSite(site);
  const fromEnv = process.env.DROPWP_APP_PASSWORD;
  const password = fromEnv ?? keychainGet(normalised, user);
  if (!password) {
    throw new DropError(
      'not_connected',
      isMac
        ? `No saved password for ${user} at ${normalised}. Run \`dropwp connect ${normalised}\` again.`
        : 'Set DROPWP_SITE, DROPWP_USER and DROPWP_APP_PASSWORD to use DropWP on this platform.',
      2,
    );
  }
  const sameSite = config && config.site.replace(/\/+$/, '') === normalised;
  return {
    site: normalised,
    apiRoot: sameSite ? config.apiRoot : null,
    user,
    password: password.replace(/\s+/g, ''),
    source: fromEnv ? 'env' : 'keychain',
  };
}

// --- Lock --------------------------------------------------------------------

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One sync pass at a time per folder. Returns a function that releases the lock. */
export async function acquireLock(root: string, waitMs = 300_000): Promise<() => void> {
  const file = path.join(dotDir(root), 'lock');
  fs.mkdirSync(dotDir(root), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8').trim() || 0);
      if (!pid || !alive(pid)) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* raced with another process */
        }
        continue;
      }
      if (Date.now() > deadline) throw new DropError('busy', 'Another sync is still running in this folder. Try again shortly.', 1);
      await sleep(200);
    }
  }
}

export function pausedFile(root: string): string {
  return path.join(dotDir(root), 'paused');
}

export function isPaused(root: string): boolean {
  return fs.existsSync(pausedFile(root));
}
