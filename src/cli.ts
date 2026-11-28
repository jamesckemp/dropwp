#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { completionScript, installCompletion } from './completion.js';
import { connect } from './connect.js';
import { configDir, findRoot, isPaused, keychainDelete, keychainGet, loadFolderConfig, pausedFile, resolveCredentials, unregisterFolder } from './config.js';
import { appendFolderLog, folderLogPath } from './log.js';
import { logPath, serviceStatus, uninstallService } from './service.js';
import { loadSiteInfo, resolveFolderType } from './site.js';
import { ensureSite, status, sync } from './sync.js';
import { DropError, type FileResult } from './types.js';
import { VERSION, toPosix } from './util.js';
import { watch } from './watch.js';
import { revokePassword } from './wp.js';

const HELP = `dropwp ${VERSION}: a folder on your Mac is your WordPress site's content.

Usage
  dropwp connect <site> [folder]   Connect a folder to a site (default folder: the current one)
  dropwp status [path]             Show every file's state, without contacting the site
  dropwp sync [path]               Sync now, both ways, and wait for it to finish
  dropwp import [folder...]        Bring the site's existing posts into the folder (default: posts and pages)
  dropwp pause | resume            Stop or restart background syncing
  dropwp info                      Show the connected site and whether background sync is running
  dropwp watch                     Sync whenever the folder changes (what the background service runs)
  dropwp disconnect                Remove the background service and the saved password
  dropwp completion zsh|bash       Print the tab completion script (connect sets it up for you)

Options
  --json             Machine-readable output, on every command
  --dry-run          sync: show what would happen and change nothing
  --force            sync <path>: make the folder win over a conflict
  --from-site        sync <path>: make the site win over a conflict
  --allow-deletes    sync: trash posts whose deletion was held
  --folder <path>    Use this DropWP folder instead of the current one
  --user <name>      connect: WordPress username
  --no-service       connect: do not install the background service
  --no-browser       connect: do not open the browser

Without a terminal, set DROPWP_SITE, DROPWP_USER and DROPWP_APP_PASSWORD.
Exit codes: 0 everything synced, 1 a file needs attention, 2 not connected or the site is unreachable.
`;

const MARKS: Record<string, string> = { synced: '✓', pending: '…', conflict: '!', held: '‖', error: '✗', ignored: '-' };
const VERBS: Record<string, string> = { create: 'created', update: 'updated', move: 'moved', trash: 'trashed', pull: 'from site', remove: 'removed', none: '' };
const WOULD: Record<string, string> = { create: 'create', update: 'update', move: 'move', trash: 'trash', pull: 'write from site', remove: 'remove', none: '' };

function exitCodeFor(results: FileResult[]): number {
  return results.some((result) => result.state === 'error' || result.state === 'conflict' || result.state === 'held') ? 1 : 0;
}

function printResults(results: FileResult[], mode: 'status' | 'sync' | 'dry-run', stopped = false): void {
  const lines: string[] = [];
  let unchanged = 0;
  for (const result of results) {
    if (result.state === 'synced' && result.action === 'none' && result.warnings.length === 0 && mode !== 'status') {
      unchanged += 1;
      continue;
    }
    let what: string = result.state;
    if (result.state === 'synced' && result.action !== 'none') what = VERBS[result.action]!;
    else if (result.state === 'pending' && result.action !== 'none') what = mode === 'sync' ? `waiting to ${WOULD[result.action]}` : `will ${WOULD[result.action]}`;
    const where = result.error?.line ? `${result.path}:${result.error.line}` : result.path;
    const tail = [result.status && result.state !== 'ignored' && result.state !== 'error' ? result.status : '', result.state === 'synced' && result.url ? result.url : ''].filter(Boolean).join('  ');
    lines.push(`${MARKS[result.state]} ${what.padEnd(14)} ${where}${tail ? `  ${tail}` : ''}`);
    if (result.error) lines.push(`    ${result.error.message}`);
    for (const warning of result.warnings) lines.push(`    ${warning.message}`);
  }
  if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
  const count = (state: string) => results.filter((result) => result.state === state).length;
  const parts = [
    [count('synced'), 'synced'],
    [count('pending'), 'pending'],
    [count('conflict'), 'in conflict'],
    [count('held'), 'held'],
    [count('error'), 'with errors'],
    [count('ignored'), 'ignored'],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, label]) => `${n} ${label}`);
  if (results.length === 0) {
    if (!stopped) process.stdout.write('Nothing here yet. Add a Markdown file to posts/ or pages/.\n');
  }
  else process.stdout.write(`${lines.length ? '\n' : ''}${parts.join(', ')}${unchanged && mode !== 'status' ? ` (${unchanged} unchanged)` : ''}.\n`);
}

/** Turns a path given on the command line into one relative to the folder root. */
function scopeFor(root: string, given: string | undefined): string | null {
  if (!given) return null;
  const abs = path.resolve(process.cwd(), given);
  const real = fs.existsSync(abs) ? fs.realpathSync(abs) : path.join(fs.existsSync(path.dirname(abs)) ? fs.realpathSync(path.dirname(abs)) : path.dirname(abs), path.basename(abs));
  let rel = toPosix(path.relative(root, real));
  if (rel.startsWith('..')) {
    // Not under the current directory: read it as relative to the folder root.
    rel = toPosix(path.normalize(given)).replace(/^\.\//, '');
    if (rel.startsWith('..') || path.isAbsolute(given)) throw new DropError('usage', `${given} is not inside ${root}.`, 2);
  }
  rel = rel.replace(/\/+$/, '');
  return rel === '' || rel === '.' ? null : rel;
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        force: { type: 'boolean' },
        'from-site': { type: 'boolean' },
        'allow-deletes': { type: 'boolean' },
        folder: { type: 'string' },
        user: { type: 'string' },
        'no-service': { type: 'boolean' },
        'no-browser': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    throw new DropError('usage', `${(error as Error).message}\nRun \`dropwp --help\` for usage.`, 2);
  }
  const { values, positionals } = parsed;
  const json = !!values.json;
  const [command, ...args] = positionals;
  const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

  if (values.version) {
    process.stdout.write(json ? `${JSON.stringify({ version: VERSION })}\n` : `${VERSION}\n`);
    return 0;
  }
  if (values.help || !command || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  switch (command) {
    case 'connect': {
      const site = args[0] ?? process.env.DROPWP_SITE;
      if (!site) throw new DropError('usage', 'Which site? Usage: dropwp connect <site> [folder]', 2);
      const result = await connect({
        site,
        folder: args[1] ?? values.folder,
        user: values.user,
        service: !values['no-service'],
        browser: !values['no-browser'],
        say: (line) => {
          if (!json) process.stdout.write(`${line}\n`);
        },
      });
      // Tab completion is set up here, as part of setup, but only for a person at a terminal.
      const completion = !json && process.stdin.isTTY && process.stdout.isTTY ? installCompletion(configDir(), os.homedir()) : null;
      if (json) emit(result);
      else {
        const others = result.post_types.filter((type) => type.folder !== 'posts' && type.folder !== 'pages');
        process.stdout.write(
          [
            `\nConnected ${result.folder} to ${result.site} as ${result.user}.`,
            result.service === 'running'
              ? 'Background sync is running.'
              : result.service === 'not_installed'
                ? 'Background sync is not installed. Run `dropwp sync` when you want to sync.'
                : `Background sync is not running. ${result.service_detail}`,
            others.length ? `This site also has: ${others.map((type) => `${type.folder}/`).join(', ')}. Create a folder with that name to use one.` : '',
            `\nTry it:\n  echo "# Hello from my folder" > "${path.join(result.folder, 'posts', 'hello.md')}"\n  dropwp status --folder "${result.folder}"\n`,
            'New files are drafts until they say `status: publish`. AGENTS.md in the folder explains everything.',
            'To bring the posts and pages already on the site into the folder, run `dropwp import`.',
            completion?.added ? `Tab completion for dropwp was added to ${completion.file.replace(os.homedir(), '~')}. Open a new terminal to use it.` : '',
          ]
            .filter(Boolean)
            .join('\n') + '\n',
        );
      }
      return 0;
    }

    case 'status': {
      const root = findRoot(values.folder, process.cwd());
      if (!loadSiteInfo(root)) await ensureSite(root, resolveCredentials(root), true);
      const results = await status(root, scopeFor(root, args[0]));
      if (json) emit(results);
      else {
        printResults(results, 'status');
        const service = serviceStatus(root);
        if (isPaused(root)) process.stdout.write('Background sync is paused. Run `dropwp resume` to restart it.\n');
        else if (service === 'stopped') process.stdout.write(`Background sync is not running. See ${logPath(root)}\n`);
      }
      return exitCodeFor(results);
    }

    case 'sync': {
      const root = findRoot(values.folder, process.cwd());
      const scope = scopeFor(root, args[0]);
      if (values.force && !args[0]) {
        throw new DropError('usage', '--force needs a path, so the folder only wins where you mean it to: dropwp sync --force posts/hello.md', 2);
      }
      if (values['from-site'] && !args[0]) {
        throw new DropError('usage', '--from-site needs a path, so the site only wins where you mean it to: dropwp sync --from-site posts/hello.md', 2);
      }
      if (values.force && values['from-site']) throw new DropError('usage', 'Use --force (the folder wins) or --from-site (the site wins), not both.', 2);
      const outcome = await sync({ root, scope, dryRun: !!values['dry-run'], force: !!values.force, fromSite: !!values['from-site'], allowDeletes: !!values['allow-deletes'] });
      if (outcome.fatal) {
        if (json) emit({ error: { code: outcome.fatal.code, message: outcome.fatal.message }, files: outcome.results });
        else {
          printResults(outcome.results, values['dry-run'] ? 'dry-run' : 'sync', true);
          process.stderr.write(`${outcome.results.length ? '\n' : ''}${outcome.fatal.message}\n`);
        }
        return 2;
      }
      if (json) emit(outcome.results);
      else printResults(outcome.results, values['dry-run'] ? 'dry-run' : 'sync');
      return exitCodeFor(outcome.results);
    }

    case 'import': {
      const root = findRoot(values.folder, process.cwd());
      const creds = resolveCredentials(root);
      const wanted = (args.length ? args : ['posts', 'pages']).map((name) => name.replace(/\/+$/, ''));
      let { site } = await ensureSite(root, creds, false);
      if (wanted.some((name) => !resolveFolderType(name, site))) ({ site } = await ensureSite(root, creds, true));
      const types = wanted.map((name) => {
        const type = resolveFolderType(name, site);
        if (!type) {
          const valid = Object.values(site.types).map((t) => (t.name === 'post' ? 'posts' : t.name === 'page' ? 'pages' : t.restBase));
          throw new DropError('usage', `No post type on this site matches "${name}". Folder names that work: ${valid.join(', ')}.`, 2);
        }
        return type.name;
      });
      const outcome = await sync({ root, dryRun: !!values['dry-run'], mirror: types, allowDeletes: !!values['allow-deletes'] });
      if (outcome.fatal) {
        if (json) emit({ error: { code: outcome.fatal.code, message: outcome.fatal.message }, files: outcome.results });
        else {
          printResults(outcome.results, values['dry-run'] ? 'dry-run' : 'sync', true);
          process.stderr.write(`${outcome.results.length ? '\n' : ''}${outcome.fatal.message}\n`);
        }
        return 2;
      }
      if (json) emit(outcome.results);
      else {
        printResults(outcome.results, values['dry-run'] ? 'dry-run' : 'sync');
        if (!values['dry-run']) process.stdout.write('From now on, posts of these types created on the site appear in the folder too.\n');
      }
      return exitCodeFor(outcome.results);
    }

    case 'info': {
      const root = findRoot(values.folder, process.cwd());
      const config = loadFolderConfig(root);
      const site = loadSiteInfo(root);
      const info = {
        ok: true,
        folder: root,
        site: process.env.DROPWP_SITE ?? config?.site ?? null,
        user: process.env.DROPWP_USER ?? config?.user ?? null,
        service: serviceStatus(root),
        paused: isPaused(root),
        log: folderLogPath(root),
        service_log: logPath(root),
        post_types: Object.values(site?.types ?? {}).map((type) => ({
          folder: type.name === 'post' ? 'posts' : type.name === 'page' ? 'pages' : type.restBase,
          type: type.name,
          taxonomies: type.taxonomies,
        })),
      };
      if (json) emit(info);
      else {
        const service = info.paused ? 'paused' : info.service === 'running' ? 'running' : info.service === 'stopped' ? 'installed but not running' : 'not installed';
        process.stdout.write(
          [
            `Folder:           ${info.folder}`,
            `Site:             ${info.site ?? 'not connected'}${info.user ? ` (as ${info.user})` : ''}`,
            `Background sync:  ${service}`,
            `Log:              ${info.log}`,
            `Post type folders: ${info.post_types.map((type) => `${type.folder}/`).join(', ') || 'unknown until the first sync'}`,
          ].join('\n') + '\n',
        );
      }
      return 0;
    }

    case 'pause':
    case 'resume': {
      const root = findRoot(values.folder, process.cwd());
      if (command === 'pause') fs.writeFileSync(pausedFile(root), `${new Date().toISOString()}\n`);
      else fs.rmSync(pausedFile(root), { force: true });
      const paused = command === 'pause';
      if (json) emit({ ok: true, paused, folder: root, service: serviceStatus(root) });
      else process.stdout.write(paused ? 'Background sync is paused. `dropwp sync` still works. Run `dropwp resume` to restart it.\n' : 'Background sync is running again.\n');
      return 0;
    }

    case 'watch': {
      const root = findRoot(values.folder, process.cwd());
      resolveCredentials(root);
      await watch(root);
      return 0;
    }

    case 'completion': {
      const script = completionScript(args[0] ?? path.basename(process.env.SHELL ?? ''));
      if (!script) throw new DropError('usage', 'Usage: dropwp completion zsh|bash', 2);
      process.stdout.write(script);
      return 0;
    }

    case 'disconnect': {
      const root = findRoot(values.folder, process.cwd());
      const config = loadFolderConfig(root);
      const service = uninstallService(root);
      // Revoke the Application Password on the site first, while we still have it. Only the one DropWP saved
      // in the Keychain: a password given in DROPWP_APP_PASSWORD belongs to whoever set it.
      const saved = config ? keychainGet(config.site, config.user) : null;
      const revoke = config && saved ? await revokePassword(config.apiRoot, config.user, saved) : { revoked: false, reason: 'No saved password.' };
      const password = config ? keychainDelete(config.site, config.user) : false;
      unregisterFolder(root);
      fs.rmSync(pausedFile(root), { force: true });
      appendFolderLog(root, [`disconnected${revoke.revoked ? ', and the password was revoked on the site' : ''}`]);
      if (json) emit({ ok: true, folder: root, service_removed: service, password_removed: password, password_revoked: revoke.revoked, ...(revoke.revoked ? {} : { revoke_error: revoke.reason }) });
      else {
        process.stdout.write(`Disconnected ${root}. The folder and its posts on the site were left as they are.\n`);
        if (revoke.revoked) process.stdout.write('The DropWP password was revoked on the site.\n');
        else if (saved && config) {
          process.stdout.write(
            `Could not revoke the password on the site (${revoke.reason}). Remove "DropWP" under Users → Profile → Application Passwords in wp-admin.\n`,
          );
        }
      }
      return 0;
    }

    default:
      throw new DropError('usage', `Unknown command "${command}". Run \`dropwp --help\` for usage.`, 2);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const json = process.argv.includes('--json');
    const drop = error instanceof DropError ? error : new DropError('unexpected', error instanceof Error ? (error.stack ?? error.message) : String(error), 2);
    if (json) process.stdout.write(`${JSON.stringify({ error: { code: drop.code, message: drop.message } }, null, 2)}\n`);
    else process.stderr.write(`${drop.message}\n`);
    process.exitCode = drop.exitCode;
  },
);
