// Shell completion scripts, generated from the command table.

import { COMMANDS, FLAGS, PROVIDER_IDS } from './commands.ts';

const visible = COMMANDS;
const names = visible.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
const flagWords = (flags: string[]) => [...flags, 'help'].flatMap((n) => [`--${FLAGS[n].name}`, ...(FLAGS[n].short ? [`-${FLAGS[n].short}`] : [])]);
const sq = (s: string) => s.replace(/'/g, "'\\''");

function bash(): string {
  const cases = visible
    .map((c) => `    ${[c.name, ...(c.aliases ?? [])].join('|')}) opts='${flagWords(c.flags).join(' ')}' ;;`)
    .join('\n');
  return `# orchez completion for bash. Add to ~/.bashrc:  source <(orchez completion bash)
_orchez() {
  local cur prev opts
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W '${names.join(' ')} help --help --version' -- "$cur") )
    return
  fi
  case "$prev" in
    --provider) COMPREPLY=( $(compgen -W '${PROVIDER_IDS.join(' ')}' -- "$cur") ); return ;;
  esac
  case "\${COMP_WORDS[1]}" in
${cases}
    completion) opts='bash zsh fish' ;;
    help) opts='${names.join(' ')}' ;;
    *) opts='' ;;
  esac
  COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
}
complete -F _orchez orchez
`;
}

function zsh(): string {
  const desc = (s: string) => sq(s.replace(/[[\]:]/g, ' ').replace(/\s+/g, ' ').trim());
  const cmdList = visible.map((c) => `    '${c.name}:${desc(c.summary)}'`).join('\n');
  const flagSpec = (n: string) => {
    const f = FLAGS[n];
    const action = f.name === 'provider' ? `:id:(${PROVIDER_IDS.join(' ')})` : f.value ? `:${f.value}: ` : '';
    const d = desc(f.desc.split(/[.(;]/)[0]);
    return f.short ? `'(-${f.short} --${f.name})'{-${f.short},--${f.name}}'[${d}]${action}'` : `'--${f.name}[${d}]${action}'`;
  };
  const cases = visible
    .map((c) => `    ${[c.name, ...(c.aliases ?? [])].join('|')}) _arguments ${[...c.flags, 'help'].map(flagSpec).join(' ')} '*: :' ;;`)
    .join('\n');
  return `#compdef orchez
# orchez completion for zsh. Add to ~/.zshrc:  source <(orchez completion zsh)
_orchez() {
  local -a commands
  commands=(
${cmdList}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case $words[2] in
${cases}
    completion) _values 'shell' bash zsh fish ;;
    help) _describe 'command' commands ;;
  esac
}
if [ "$funcstack[1]" = "_orchez" ]; then
  _orchez "$@"
else
  compdef _orchez orchez
fi
`;
}

function fish(): string {
  const L = ['# orchez completion for fish. Save as ~/.config/fish/completions/orchez.fish', 'complete -c orchez -f'];
  for (const c of visible) L.push(`complete -c orchez -n __fish_use_subcommand -a ${c.name} -d '${sq(c.summary)}'`);
  for (const c of visible) {
    const when = `'__fish_seen_subcommand_from ${[c.name, ...(c.aliases ?? [])].join(' ')}'`;
    for (const n of c.flags) {
      const f = FLAGS[n];
      const vals = f.name === 'provider' ? ` -x -a '${PROVIDER_IDS.join(' ')}'` : f.value ? ' -r' : '';
      L.push(`complete -c orchez -n ${when} -l ${f.name}${f.short ? ` -s ${f.short}` : ''}${vals} -d '${sq(f.desc.split(/[.(;]/)[0].trim())}'`);
    }
  }
  L.push(`complete -c orchez -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish'`);
  L.push(`complete -c orchez -s h -l help -d 'Show help'`);
  return L.join('\n') + '\n';
}

export const SHELLS = ['bash', 'zsh', 'fish'] as const;
export function completionScript(shell: string): string | null {
  return shell === 'bash' ? bash() : shell === 'zsh' ? zsh() : shell === 'fish' ? fish() : null;
}
