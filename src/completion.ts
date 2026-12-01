/** Tab completion for zsh and bash. `dropwp completion zsh` prints it, to be loaded from the shell's startup file. */

const COMMANDS: [string, string][] = [
  ['connect', 'Connect a folder to a site'],
  ['status', "Show every file's state"],
  ['sync', 'Sync now, both ways'],
  ['import', "Bring the site's existing posts into the folder"],
  ['pause', 'Stop background syncing'],
  ['resume', 'Restart background syncing'],
  ['info', 'Show the connected site and background sync'],
  ['watch', 'Sync whenever the folder changes'],
  ['disconnect', 'Remove the service and the saved password'],
  ['completion', 'Print the tab completion script for zsh or bash'],
];

const COMMON: [string, string][] = [
  ['--json', 'Machine-readable output'],
  ['--folder', 'Use this DropWP folder instead of the current one'],
];

const FLAGS: Record<string, [string, string][]> = {
  connect: [
    ['--user', 'WordPress username'],
    ['--no-service', 'Do not install the background service'],
    ['--no-browser', 'Do not open the browser'],
  ],
  import: [['--dry-run', 'Show what would happen and change nothing']],
  sync: [
    ['--dry-run', 'Show what would happen and change nothing'],
    ['--force', 'Make the folder win over a conflict (needs a path)'],
    ['--from-site', 'Make the site win over a conflict (needs a path)'],
    ['--allow-deletes', 'Trash posts whose deletion was held'],
  ],
};

/** Commands whose positional argument is a path inside the folder. */
const PATH_COMMANDS = ['status', 'sync'];

const zshEscape = (text: string) => text.replace(/[\\'[\]:]/g, (c) => (c === "'" ? "'\\''" : `\\${c}`));

function zsh(): string {
  const commands = COMMANDS.map(([name, help]) => `    '${name}:${zshEscape(help)}'`).join('\n');
  const spec = (flags: [string, string][]) =>
    flags
      .map(([flag, help]) => {
        const value = flag === '--folder' ? ':folder:_files -/' : flag === '--user' ? ':username:' : '';
        return `'${flag}[${zshEscape(help)}]${value}'`;
      })
      .join(' ');
  const cases = COMMANDS.map(([name]) => {
    const flags = [...COMMON, ...(FLAGS[name] ?? [])];
    let positional = '';
    if (name === 'connect') positional = " '1:site:' '2:folder:_files -/'";
    else if (PATH_COMMANDS.includes(name)) positional = " '1:path:_files'";
    else if (name === 'completion') return `      completion) _arguments '1:shell:(zsh bash)' ;;`;
    return `      ${name}) _arguments ${spec(flags)}${positional} ;;`;
  }).join('\n');
  return `#compdef dropwp
_dropwp() {
  local -a commands
  commands=(
${commands}
  )
  local state
  _arguments -C '1:command:->command' '*::argument:->argument'
  case $state in
    command) _describe 'dropwp command' commands ;;
    argument)
      case $words[1] in
${cases}
      esac ;;
  esac
}
if ! (( $+functions[compdef] )); then autoload -Uz compinit && compinit; fi
compdef _dropwp dropwp
`;
}

function bash(): string {
  const cases = COMMANDS.map(([name]) => {
    const flags = [...COMMON, ...(FLAGS[name] ?? [])].map(([flag]) => flag).join(' ');
    const words = name === 'completion' ? 'zsh bash' : flags;
    return `    ${name}) words="${words}" ;;`;
  }).join('\n');
  return `_dropwp() {
  local cur=\${COMP_WORDS[COMP_CWORD]} prev=\${COMP_WORDS[COMP_CWORD-1]} words
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=($(compgen -W "${COMMANDS.map(([name]) => name).join(' ')}" -- "$cur"))
    return
  fi
  case $prev in
    --folder) COMPREPLY=($(compgen -d -- "$cur")); return ;;
    --user) return ;;
  esac
  case \${COMP_WORDS[1]} in
${cases}
  esac
  if [[ $cur == -* ]]; then
    COMPREPLY=($(compgen -W "$words" -- "$cur"))
  elif [[ \${COMP_WORDS[1]} != completion ]]; then
    COMPREPLY=($(compgen -f -- "$cur"))
  else
    COMPREPLY=($(compgen -W "$words" -- "$cur"))
  fi
}
complete -o filenames -F _dropwp dropwp
`;
}

export function completionScript(shell: string | undefined): string | null {
  if (shell === 'zsh') return zsh();
  if (shell === 'bash') return bash();
  return null;
}

/** The line to add to the shell's startup file, or null for a shell without completion. */
export function completionHint(shellPath = process.env.SHELL ?? ''): { file: string; line: string } | null {
  const shell = shellPath.split('/').pop();
  if (shell === 'zsh') return { file: '~/.zshrc', line: 'eval "$(dropwp completion zsh)"' };
  if (shell === 'bash') return { file: '~/.bash_profile', line: 'eval "$(dropwp completion bash)"' };
  return null;
}
