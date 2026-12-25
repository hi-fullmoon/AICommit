const TOP_LEVEL = [
  'setup',
  'update',
  'doctor',
  'inspect',
  'plan',
  'mcp',
  'config',
  'policy',
  'completion',
  'generate',
  'apply',
  'split',
  '--help',
  '--version',
  '--cwd',
  '--lang',
  '--provider',
  '--model',
  '--scope',
  '--plan',
  '--hint',
  '--offline',
  '--reasoning',
  '--no-reasoning',
  '--dry-run',
  '--yes',
  '--allow-single-fallback',
  '--output',
  '--debug',
];

const BASH = `# bash completion for aicommit
_aicommit() {
  local cur prev command
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  command="\${COMP_WORDS[1]}"

  case "$command" in
    config) COMPREPLY=( $(compgen -W "show validate path --cwd --provider --model --output --debug" -- "$cur") ); return ;;
    policy) COMPREPLY=( $(compgen -W "template check --cwd --file --message --stdin --range --output --debug" -- "$cur") ); return ;;
    inspect) COMPREPLY=( $(compgen -W "--cwd --scope --output --debug" -- "$cur") ); return ;;
    plan) COMPREPLY=( $(compgen -W "create update validate --cwd --scope --plan --file --message --groups-json --stdin --output --debug" -- "$cur") ); return ;;
    doctor) COMPREPLY=( $(compgen -W "--cwd --provider --model --offline --output --debug" -- "$cur") ); return ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") ); return ;;
    split) COMPREPLY=( $(compgen -W "run plan apply resume abort status --cwd --scope --file --plan --hint --yes --allow-single-fallback --output --debug" -- "$cur") ); return ;;
  esac
  case "$prev" in
    --lang|-l) COMPREPLY=( $(compgen -W "zh en" -- "$cur") ); return ;;
    --reasoning) COMPREPLY=( $(compgen -W "low medium high xhigh max" -- "$cur") ); return ;;
    --scope) COMPREPLY=( $(compgen -W "staged all" -- "$cur") ); return ;;
    --output) COMPREPLY=( $(compgen -W "text json" -- "$cur") ); return ;;
  esac
  COMPREPLY=( $(compgen -W "${TOP_LEVEL.join(' ')}" -- "$cur") )
}
complete -F _aicommit aicommit
`;

const ZSH = `#compdef aicommit
_aicommit() {
  local curcontext="$curcontext" state state_descr line
  local -a commands options
  typeset -A opt_args
  commands=(
    'setup:interactive configuration wizard'
    'update:update the global npm installation'
    'doctor:diagnose configuration and connectivity'
    'inspect:inspect repository changes, policy, sensitivity, and split state'
    'plan:create, update, or validate a commit plan'
    'mcp:start stdio MCP server for AI agents'
    'config:inspect or validate configuration'
    'policy:print or enforce a repository team policy'
    'completion:generate shell completion'
    'generate:export one commit plan'
    'apply:apply a validated commit plan'
    'split:run, plan, apply, resume, abort, or inspect split commits'
  )
  options=(
    '--help[show help]'
    '--version[show version]'
    '--cwd=[target working directory]:directory:_directories'
    '--lang=[commit language]:language:(zh en)'
    '--provider=[provider name]:provider:'
    '--model=[model name]:model:'
    '--scope=[change scope]:scope:(staged all)'
    '--file=[commit plan or commit-message file]:path:_files'
    '--plan=[managed plan id]:plan:'
    '--message=[inline commit message]:message:'
    '--groups-json=[commit groups JSON]:json:'
    '--stdin[read message or plan JSON from stdin]'
    '--hint=[short intent hint for generation]:hint:'
    '--offline[skip remote connectivity check in doctor]'
    '--range=[Git range for policy check]:revision:'
    '--reasoning=[reasoning effort]:effort:(low medium high xhigh max)'
    '--no-reasoning[disable reasoning]'
    '--dry-run[review without committing]'
    '--yes[accept without prompts]'
    '--allow-single-fallback[allow non-interactive split to commit one conservative group]'
    '--output=[output mode]:output:(text json)'
    '--debug[show debug details]'
  )
  _arguments -C $options '1:command:->command' '*::argument:->args'
  case $state in
    command)
      _describe 'command' commands
      ;;
    args)
      case $line[1] in
        config) _values 'config action' show validate path ;;
        policy) _values 'policy action' template check ;;
        plan) _values 'plan action' create update validate ;;
        completion) _values 'shell' bash zsh fish ;;
        split) _values 'split action' run plan apply resume abort status ;;
      esac
      ;;
  esac
}
_aicommit "$@"
`;

const FISH = `# fish completion for aicommit
complete -c aicommit -f
complete -c aicommit -n '__fish_use_subcommand' -a setup -d 'Interactive configuration wizard'
complete -c aicommit -n '__fish_use_subcommand' -a update -d 'Update the global npm installation'
complete -c aicommit -n '__fish_use_subcommand' -a doctor -d 'Diagnose configuration and connectivity'
complete -c aicommit -n '__fish_use_subcommand' -a inspect -d 'Inspect repository changes, policy, and split state'
complete -c aicommit -n '__fish_use_subcommand' -a plan -d 'Create, update, or validate a commit plan'
complete -c aicommit -n '__fish_use_subcommand' -a mcp -d 'Start stdio MCP server for AI agents'
complete -c aicommit -n '__fish_use_subcommand' -a config -d 'Inspect or validate configuration'
complete -c aicommit -n '__fish_use_subcommand' -a policy -d 'Print or enforce a repository team policy'
complete -c aicommit -n '__fish_use_subcommand' -a completion -d 'Generate shell completion'
complete -c aicommit -n '__fish_use_subcommand' -a generate -d 'Export one commit plan'
complete -c aicommit -n '__fish_use_subcommand' -a apply -d 'Apply a validated commit plan'
complete -c aicommit -n '__fish_use_subcommand' -a split -d 'Run, plan, apply, resume, or abort split commits'
complete -c aicommit -n '__fish_seen_subcommand_from config' -a 'show validate path'
complete -c aicommit -n '__fish_seen_subcommand_from policy' -a 'template check'
complete -c aicommit -n '__fish_seen_subcommand_from plan' -a 'create update validate'
complete -c aicommit -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish'
complete -c aicommit -n '__fish_seen_subcommand_from split' -a 'run plan apply resume abort status'
complete -c aicommit -s h -l help -d 'Show help'
complete -c aicommit -s v -l version -d 'Show version'
complete -c aicommit -s C -l cwd -r -d 'Target working directory'
complete -c aicommit -s l -l lang -x -a 'zh en' -d 'Commit language'
complete -c aicommit -s p -l provider -x -d 'Provider name'
complete -c aicommit -s m -l model -x -d 'Model name'
complete -c aicommit -l scope -x -a 'staged all' -d 'Change scope'
complete -c aicommit -l file -r -d 'Commit plan file'
complete -c aicommit -l plan -r -d 'Managed plan id'
complete -c aicommit -l message -r -d 'Inline commit message'
complete -c aicommit -l groups-json -r -d 'Commit groups JSON'
complete -c aicommit -l stdin -d 'Read message or plan JSON from stdin'
complete -c aicommit -l hint -r -d 'Short intent hint for generation'
complete -c aicommit -l offline -d 'Skip remote connectivity check in doctor'
complete -c aicommit -l range -r -d 'Git range for policy check'
complete -c aicommit -l reasoning -x -a 'low medium high xhigh max' -d 'Reasoning effort'
complete -c aicommit -l no-reasoning -d 'Disable reasoning'
complete -c aicommit -l dry-run -d 'Review without committing'
complete -c aicommit -s y -l yes -d 'Accept without prompts'
complete -c aicommit -l allow-single-fallback -d 'Allow non-interactive split to commit one conservative group'
complete -c aicommit -l output -x -a 'text json' -d 'Output mode'
complete -c aicommit -l debug -d 'Show debug details'
`;

const SCRIPTS = { bash: BASH, zsh: ZSH, fish: FISH };

export function generateCompletion(shell) {
  const script = SCRIPTS[shell];
  if (!script) throw new Error(`Unsupported shell: ${shell}. Use bash, zsh, or fish.`);
  return script;
}
