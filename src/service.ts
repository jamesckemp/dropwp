import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir, isMac, logsDir } from './config.js';
import { sha256 } from './util.js';

/** The background service is a per-folder macOS LaunchAgent that runs `dropwp watch`. */

export type ServiceStatus = 'running' | 'stopped' | 'not_installed' | 'unsupported';

export function serviceLabel(root: string): string {
  return `app.dropwp.${sha256(root).slice(0, 10)}`;
}

function agentsDir(): string {
  return process.env.DROPWP_LAUNCH_AGENTS_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function plistPath(root: string): string {
  return path.join(agentsDir(), `${serviceLabel(root)}.plist`);
}

function launcherPath(root: string): string {
  return path.join(configDir(), 'launchers', `${serviceLabel(root)}.sh`);
}

export function logPath(root: string): string {
  return path.join(logsDir(), `${path.basename(root).replace(/[^A-Za-z0-9._-]+/g, '-')}-${sha256(root).slice(0, 6)}.log`);
}

function domain(): string {
  return `gui/${process.getuid?.() ?? 501}`;
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function launcher(root: string): string {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
  return `#!/bin/sh
# Started by launchd to keep one folder in sync with its WordPress site.
# Written by \`dropwp connect\`; removed by \`dropwp disconnect\`.
NODE=${quote(process.execPath)}
CLI=${quote(cli)}
FOLDER=${quote(root)}

if [ -x "$NODE" ] && [ -f "$CLI" ]; then
  exec "$NODE" "$CLI" watch --folder "$FOLDER"
fi

# Node or DropWP has moved, for example after a Node upgrade. Find both again through the login shell.
FOUND=$("\${SHELL:-/bin/zsh}" -ilc 'echo "NODE=$(command -v node)"; echo "BIN=$(command -v dropwp)"' 2>/dev/null)
NEW_NODE=$(echo "$FOUND" | sed -n 's/^NODE=//p' | tail -n 1)
BIN=$(echo "$FOUND" | sed -n 's/^BIN=//p' | tail -n 1)
if [ -x "$NEW_NODE" ] && [ -f "$BIN" ]; then
  exec "$NEW_NODE" "$BIN" watch --folder "$FOLDER"
fi

echo "dropwp: could not find Node or the dropwp command. Run 'dropwp connect' again." >&2
exit 78
`;
}

function plist(root: string): string {
  const env: Record<string, string> = { PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, DROPWP_SERVICE: '1' };
  for (const name of ['DROPWP_KEYCHAIN_SERVICE', 'DROPWP_CONFIG_DIR', 'DROPWP_LOG_DIR', 'DROPWP_NO_NOTIFY', 'DROPWP_UPDATE_CHECK_MS']) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  const envXml = Object.entries(env)
    .map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`)
    .join('\n');
  const log = xml(logPath(root));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(serviceLabel(root))}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xml(launcherPath(root))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

function launchctl(...args: string[]) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}

export function serviceStatus(root: string): ServiceStatus {
  if (!isMac) return 'unsupported';
  const result = launchctl('print', `${domain()}/${serviceLabel(root)}`);
  if (result.status !== 0) return fs.existsSync(plistPath(root)) ? 'stopped' : 'not_installed';
  return /state = running/.test(result.stdout) ? 'running' : 'stopped';
}

/** Installs the service and starts it. Safe to run again. */
export function installService(root: string): { status: ServiceStatus; detail: string } {
  if (!isMac) return { status: 'unsupported', detail: 'Background sync needs macOS. Run `dropwp watch` or `dropwp sync` yourself.' };
  fs.mkdirSync(path.dirname(launcherPath(root)), { recursive: true });
  fs.mkdirSync(agentsDir(), { recursive: true });
  fs.mkdirSync(logsDir(), { recursive: true });
  fs.writeFileSync(launcherPath(root), launcher(root), { mode: 0o755 });
  fs.writeFileSync(plistPath(root), plist(root));
  launchctl('bootout', `${domain()}/${serviceLabel(root)}`);
  let started = launchctl('bootstrap', domain(), plistPath(root));
  if (started.status !== 0) {
    // bootout is asynchronous: give launchd a moment to let go of the old job.
    spawnSync('/bin/sleep', ['1']);
    started = launchctl('bootstrap', domain(), plistPath(root));
  }
  if (started.status !== 0) return { status: 'stopped', detail: (started.stderr || started.stdout).trim() };
  for (let i = 0; i < 20; i += 1) {
    if (serviceStatus(root) === 'running') return { status: 'running', detail: '' };
    spawnSync('/bin/sleep', ['0.25']);
  }
  return { status: serviceStatus(root), detail: `See ${logPath(root)}` };
}

export function uninstallService(root: string): boolean {
  if (!isMac) return false;
  const installed = fs.existsSync(plistPath(root));
  launchctl('bootout', `${domain()}/${serviceLabel(root)}`);
  for (const file of [plistPath(root), launcherPath(root)]) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* not there */
    }
  }
  return installed;
}
