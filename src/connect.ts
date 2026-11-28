import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { CLAUDE_MD, writeAgentsMd } from './agentsmd.js';
import { dotDir, isMac, keychainSet, loadFolderConfig, registerFolder, saveFolderConfig } from './config.js';
import { installService, type ServiceStatus } from './service.js';
import { fetchSiteInfo, folderNameFor, saveSiteInfo } from './site.js';
import { DropError, type SiteInfo } from './types.js';
import { WpClient, WpError, discover, normaliseSite } from './wp.js';

/** Identifies DropWP on the site's Application Passwords screen. */
const APP_ID = '6f1d2c8e-5b0a-4d53-9a37-d1c0e5b7a4f2';

export interface ConnectOptions {
  site: string;
  folder?: string;
  user?: string;
  service: boolean;
  browser: boolean;
  /** Human-readable progress. Silent with `--json`. */
  say: (line: string) => void;
}

export interface ConnectResult {
  ok: true;
  folder: string;
  site: string;
  user: string;
  service: ServiceStatus;
  service_detail: string;
  post_types: { folder: string; type: string; taxonomies: string[] }[];
  credentials: 'keychain' | 'environment';
}

function ask(question: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    const out = rl as unknown as { _writeToOutput: (text: string) => void };
    let shown = false;
    out._writeToOutput = (text: string) => {
      if (!shown) {
        process.stdout.write(question);
        shown = true;
      } else if (text.includes('\n')) process.stdout.write('\n');
    };
  }
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function readPipedInput(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

/** `dropwp connect <site> [folder]`. Checks everything before it creates anything. */
export async function connect(options: ConnectOptions): Promise<ConnectResult> {
  const { say } = options;
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  const site = normaliseSite(options.site);

  // 0. The folder: the one given, or the current one. Never the home folder or the disk itself.
  const root = path.resolve(options.folder ?? process.cwd());
  if (root === path.parse(root).root || root === path.resolve(os.homedir())) {
    throw new DropError(
      'unsafe_folder',
      `${root} is too broad to sync. Make a folder for the site and run connect inside it, or give one: dropwp connect ${options.site} ~/DropWP/site. Nothing was created.`,
      2,
    );
  }

  // 1. Find the site's REST API and its Application Passwords screen.
  const index = await discover(site);
  if (!index.authUrl) {
    const https = site.startsWith('https://');
    throw new DropError(
      'app_passwords_unavailable',
      `${site} does not offer Application Passwords, which DropWP uses to sign in. The usual causes: ${https ? '' : 'the site is not served over HTTPS; '}WordPress is older than 5.6; or a security plugin has turned them off. Nothing was created.`,
      2,
    );
  }

  // 2. Username.
  let user = options.user ?? process.env.DROPWP_USER ?? '';
  if (!user) {
    if (!interactive) throw new DropError('needs_terminal', 'No terminal to ask for the username. Pass --user, or set DROPWP_USER.', 2);
    user = await ask('WordPress username: ');
  }
  if (!user) throw new DropError('needs_user', 'A WordPress username is needed.', 2);

  // 3 and 4. Password: approve in the browser, then paste.
  let password = process.env.DROPWP_APP_PASSWORD ?? '';
  const fromEnv = !!password;
  if (!password) {
    if (!interactive) password = await readPipedInput();
    else {
      const url = `${index.authUrl}${index.authUrl.includes('?') ? '&' : '?'}${new URLSearchParams({ app_name: `DropWP on ${os.hostname().replace(/\.local$/, '')}`, app_id: APP_ID })}`;
      say(`\nOpening ${new URL(site).host} in your browser. Approve DropWP there, then copy the password WordPress shows.`);
      say(`If the browser does not open, go to:\n  ${url}\n`);
      if (options.browser && isMac) spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
      password = await ask('Paste the password here: ', true);
    }
  }
  password = password.replace(/\s+/g, '');
  if (!password) throw new DropError('needs_password', 'No application password was given. Set DROPWP_APP_PASSWORD or pipe it in.', 2);

  // Verify, and check the account can do what DropWP needs.
  const client = new WpClient(index.apiRoot, user, password);
  let info: SiteInfo;
  try {
    const me = await client.get<{ name?: string; capabilities?: Record<string, boolean> }>('wp/v2/users/me', { context: 'edit' });
    const caps = me.capabilities ?? {};
    const missing = [
      ['edit_posts', 'edit posts'],
      ['publish_posts', 'publish posts'],
      ['upload_files', 'upload files'],
    ].filter(([cap]) => !caps[cap!]);
    if (missing.length > 0) {
      throw new DropError(
        'insufficient_role',
        `${user} cannot ${missing.map(([, label]) => label).join(' or ')} on ${site}. Use an account with the Author role or above. Nothing was created.`,
        2,
      );
    }
    info = await fetchSiteInfo(client, index);
  } catch (error) {
    if (error instanceof WpError) {
      if (error.network) throw new DropError('unreachable', `Could not reach ${site}: ${error.message}`, 2);
      throw new DropError(
        'auth_failed',
        `${site} did not accept that username and password (${error.message.replace(/<[^>]+>/g, '')}). Check the username, and paste the password exactly as WordPress showed it. Nothing was created.`,
        2,
      );
    }
    throw error;
  }

  // 5. Save the password. It never goes in the folder.
  const base = index.home || site;
  if (isMac) keychainSet(base, user, password);
  else if (!fromEnv) {
    throw new DropError('no_keychain', 'This platform has no Keychain. Set DROPWP_SITE, DROPWP_USER and DROPWP_APP_PASSWORD and run `dropwp sync`.', 2);
  }

  // 6. The folder.
  fs.mkdirSync(root, { recursive: true });
  const real = fs.realpathSync(root);
  const previous = loadFolderConfig(real);
  if (previous && previous.site.replace(/\/+$/, '') !== base) {
    throw new DropError('other_site', `${real} is already connected to ${previous.site}. One folder connects to one site: choose another folder.`, 2);
  }
  fs.mkdirSync(path.join(real, 'posts'), { recursive: true });
  fs.mkdirSync(path.join(real, 'pages'), { recursive: true });
  fs.mkdirSync(dotDir(real), { recursive: true });
  saveFolderConfig(real, { site: base, apiRoot: index.apiRoot, user });
  info.requested = normaliseSite(base);
  saveSiteInfo(real, info);
  const write = (name: string, content: string) => {
    const file = path.join(real, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, content);
  };
  writeAgentsMd(real, info);
  write('CLAUDE.md', CLAUDE_MD);
  write(path.join('.dropwp', '.gitignore'), 'cache.json\nlock\npaused\nlogged.json\ntrash/\n');
  registerFolder(real, base);

  // 7. The background service.
  let service: { status: ServiceStatus; detail: string } = { status: 'not_installed', detail: '' };
  if (options.service) service = installService(real);

  return {
    ok: true,
    folder: real,
    site: base,
    user,
    service: service.status,
    service_detail: service.detail,
    post_types: Object.values(info.types).map((type) => ({
      folder: type.name === 'post' ? 'posts' : type.name === 'page' ? 'pages' : folderNameFor(type),
      type: type.name,
      taxonomies: type.taxonomies,
    })),
    credentials: isMac ? 'keychain' : 'environment',
  };
}
