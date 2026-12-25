import { createRequire } from 'node:module';

import chalk from 'chalk';

import { ERROR_CATEGORIES, fail } from './errors.js';
import { REASONING_EFFORTS } from './providers.js';

const _require = createRequire(import.meta.url);
const { version: VERSION } = _require('../package.json');

function showHelp() {
  console.log(`
  ${chalk.cyan.bold('aicommit')} — AI-powered git commit message generator

  ${chalk.bold('Usage:')}
    ${chalk.dim('$')} aicommit [path] [options]
    ${chalk.dim('$')} aicommit setup
    ${chalk.dim('$')} aicommit update
    ${chalk.dim('$')} aicommit generate --scope=staged|all [--file=<path>] [options]
    ${chalk.dim('$')} aicommit apply (--plan=<id>|--file=<path>) [options]
    ${chalk.dim('$')} aicommit inspect [--scope=staged|all] [options]
    ${chalk.dim('$')} aicommit plan <create|update|validate> [options]
    ${chalk.dim('$')} aicommit split [run|plan|apply|resume|abort|status] [options]
    ${chalk.dim('$')} aicommit mcp

  ${chalk.bold('Everyday commands:')}
    setup                 Interactive configuration wizard
    update                Update the global npm installation to latest
    doctor                Diagnose runtime, config, credentials, and connectivity
    inspect               Inspect repository changes, policy, sensitivity, and split state locally
    split                 Plan and create file-level logical commits
    generate              Export one validated commit plan without committing
    apply                 Apply a validated commit plan (by --plan or --file)

  ${chalk.bold('Advanced commands:')}
    plan create           Create a validated plan from caller-supplied message or groups JSON
    plan update           Update messages or group assignments in an existing plan
    plan validate         Validate a plan against policy and current repository state
    mcp                   Start the stdio MCP server for AI coding agents
    config show           Print the effective configuration with secrets redacted
    config validate       Parse, merge, and validate configuration without reading credentials
    config path           Print user, project, and team-policy paths
    policy template       Print a safe repository team-policy template
    policy check          Validate a message, file, stdin, or Git range with the effective team policy
    completion            Generate Bash, Zsh, or Fish completion on stdout
    split plan            Generate and export a fingerprinted JSON plan
    split apply           Validate and apply an exported or managed JSON plan
    split resume          Resume the repository's unfinished transaction
    split abort           Discard recovery metadata; keep commits and changes
    split status          Inspect recovery metadata without changing Git state

  ${chalk.bold('Arguments:')}
    path                  Target directory (default: current directory)

  ${chalk.bold('Options:')}
    -h, --help            Show this help message
    -v, --version         Show version number
    -C, --cwd=<dir>       Run in the target directory
    -l, --lang=<zh|en>    Commit message language (default: zh)
    -p, --provider=<name> Use the named provider from config "providers"
    -m, --model=<name>    Use a named model from the selected provider
    --scope=<scope>       Scope for inspect, dry-run, generate, plan, or split: staged, all
    --file=<path>         Commit-plan artifact or commit-message file
    --plan=<id>           Managed plan id stored under .git/aicommit/plans/
    --message=<text>      Inline commit message for "policy check" or "plan create|update"
    --groups-json=<json>  JSON array/object of commit groups for "plan create|update"
    --stdin               Read message or plan JSON payload from stdin
    --hint=<text>         Short intent hint for commit or split generation (max 500 chars)
    --offline             Skip remote connectivity check in "doctor"
    --range=<revision>    Git revision/range for "policy check" (default: HEAD)
    --reasoning=<level>   Set reasoning effort (enabled by default: medium)
    --no-reasoning        Explicitly disable reasoning when supported
    --dry-run             Generate and review without creating commits
    -y, --yes             Non-interactive: accept the generated message/plan
    --allow-single-fallback  Let non-interactive split commit one complete group if planning exhausts its budget
    --output=<text|json>  Output mode; JSON requires --yes for commit flows
    --debug               Print debug info (parsed args, final config, etc.)

  ${chalk.bold('Examples:')}
    aicommit              Commit changes in current directory (Chinese)
    aicommit --lang=en    Generate English commit message
    aicommit split --scope=staged  Split only the reviewed index snapshot
    aicommit --dry-run    Review a generated message without committing
    aicommit --yes        Commit already staged changes without prompts
`);
}

function showVersion() {
  console.log(`aicommit v${VERSION}`);
}

// Read the value for an option like -l/--lang or -p/--provider. The next
// argument must exist and must not be another flag — otherwise `-l -s`
// would silently swallow "-s" as the value.
function takeValue(args, i, arg, hint) {
  const next = args[i + 1];
  if (!next || next.startsWith('-')) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Missing value for ${arg}. Use ${arg}=<${hint}>`);
  }
  return next;
}

function parsedDefaults(overrides = {}) {
  return {
    targetPath: null,
    cliLang: null,
    cliProvider: null,
    cliModel: null,
    cliReasoning: null,
    cliHint: null,
    output: 'text',
    debug: false,
    split: null,
    splitCommand: null,
    generate: false,
    generateScope: null,
    previewScope: null,
    inspect: false,
    inspectScope: null,
    planAction: null,
    planScope: null,
    planId: null,
    inlineMessage: null,
    groupsJson: null,
    readStdin: false,
    splitPlanFile: null,
    dryRun: false,
    yes: false,
    allowSingleFallback: false,
    setup: false,
    update: false,
    doctor: false,
    offline: false,
    mcp: false,
    configAction: null,
    policyAction: null,
    policyMessageFile: null,
    policyRange: null,
    completionShell: null,
    help: false,
    version: false,
    ...overrides,
  };
}

export function parseArgs(args = process.argv.slice(2)) {
  if (args[0] === 'stats' || args[0] === 'preset') {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `The "${args[0]}" command was removed to keep aicommit focused on commit generation.`,
    );
  }

  // "setup" is a standalone subcommand — it doesn't combine with the
  // commit-flow options, so short-circuit before parsing them.
  if (args[0] === 'setup') {
    if (args.length > 1) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        `"setup" takes no arguments — got: ${args.slice(1).join(' ')}`,
      );
    }
    return parsedDefaults({ setup: true });
  }

  if (args[0] === 'completion') {
    const shell = args[1];
    if (args.length !== 2 || !['bash', 'zsh', 'fish'].includes(shell)) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'completion requires one shell: bash, zsh, or fish.');
    }
    return parsedDefaults({ completionShell: shell });
  }

  if (args[0] === 'mcp') {
    if (args.length > 1) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        `"mcp" takes no arguments — got: ${args.slice(1).join(' ')}`,
      );
    }
    return parsedDefaults({ mcp: true });
  }

  const update = args[0] === 'update';
  if (update) args = args.slice(1);

  const inspect = !update && args[0] === 'inspect';
  if (inspect) args = args.slice(1);

  let planAction = null;
  if (!update && !inspect && args[0] === 'plan') {
    planAction = args[1];
    if (!['create', 'update', 'validate'].includes(planAction)) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'plan requires one action: create, update, or validate.');
    }
    args = args.slice(2);
  }

  if (!update && args[0] === 'policy' && args[1] === 'template') {
    if (args.length !== 2) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'policy template takes no arguments.');
    }
    return parsedDefaults({ policyAction: 'template' });
  }

  let policyAction = null;
  if (!update && args[0] === 'policy') {
    policyAction = args[1];
    if (policyAction !== 'check') {
      throw fail(ERROR_CATEGORIES.CONFIG, 'policy requires one action: template or check.');
    }
    args = args.slice(2);
  }

  let configAction = null;
  if (!update && args[0] === 'config') {
    configAction = args[1];
    if (!['show', 'validate', 'path'].includes(configAction)) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'config requires one action: show, validate, or path.');
    }
    args = args.slice(2);
  }

  const generate = !update && args[0] === 'generate';
  if (generate) args = args.slice(1);

  let splitCommand = null;
  if (!update && args[0] === 'apply') {
    splitCommand = 'apply';
    args = args.slice(1);
  }
  if (!update && args[0] === 'split') {
    const requestedAction = args[1];
    const actions = ['run', 'plan', 'apply', 'resume', 'abort', 'status'];
    if (!requestedAction || requestedAction.startsWith('-')) {
      // Keep the common path short: `aicommit split` is the interactive
      // split flow, while explicit actions remain available for automation
      // and recovery.
      splitCommand = 'run';
      args = args.slice(1);
    } else if (actions.includes(requestedAction)) {
      splitCommand = requestedAction;
      args = args.slice(2);
    } else {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        'split requires one action: run, plan, apply, resume, abort, or status.',
      );
    }
  }

  const doctor = !update && args[0] === 'doctor';
  if (doctor) args = args.slice(1);

  let targetPath = null;
  let cwdOption = null;
  let cliLang = null;
  let cliProvider = null;
  let cliModel = null;
  let cliReasoning = null;
  let cliHint = null;
  let output = 'text';
  let debug = false;
  let split = null;
  let generateScope = null;
  let previewScope = null;
  let inspectScope = null;
  let planScope = null;
  let planId = null;
  let inlineMessage = null;
  let groupsJson = null;
  let readStdin = false;
  let splitPlanFile = null;
  let policyMessageFile = null;
  let policyRange = null;
  let splitScopeOption = false;
  let dryRun = false;
  let yes = false;
  let allowSingleFallback = false;
  let offline = false;
  const setup = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '-h' || arg === '--help') {
      showHelp();
      return parsedDefaults({ output, help: true });
    }

    if (arg === '-v' || arg === '--version') {
      showVersion();
      return parsedDefaults({ output, version: true });
    }

    if (arg === '--debug') {
      debug = true;
      continue;
    }

    if (arg === '-C' || arg === '--cwd') {
      cwdOption = takeValue(args, i, arg, 'dir');
      i++;
      continue;
    }

    if (arg.startsWith('--cwd=')) {
      cwdOption = arg.slice('--cwd='.length);
      if (!cwdOption) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --cwd.');
      continue;
    }

    if (arg === '--offline') {
      offline = true;
      continue;
    }

    if (arg === '--stdin') {
      readStdin = true;
      continue;
    }

    if (arg === '--plan') {
      planId = takeValue(args, i, arg, 'id');
      i++;
      continue;
    }

    if (arg.startsWith('--plan=')) {
      planId = arg.slice('--plan='.length);
      if (!planId) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --plan.');
      continue;
    }

    if (arg === '--message') {
      inlineMessage = takeValue(args, i, arg, 'text');
      i++;
      continue;
    }

    if (arg.startsWith('--message=')) {
      inlineMessage = arg.slice('--message='.length);
      if (!inlineMessage) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --message.');
      continue;
    }

    if (arg === '--groups-json') {
      groupsJson = takeValue(args, i, arg, 'json');
      i++;
      continue;
    }

    if (arg.startsWith('--groups-json=')) {
      groupsJson = arg.slice('--groups-json='.length);
      if (!groupsJson) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --groups-json.');
      continue;
    }

    if (arg === '--hint') {
      cliHint = takeValue(args, i, arg, 'text');
      i++;
      continue;
    }

    if (arg.startsWith('--hint=')) {
      cliHint = arg.slice('--hint='.length);
      if (!cliHint) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --hint.');
      continue;
    }

    if (arg === '--output') {
      output = takeValue(args, i, arg, 'text|json');
      i++;
      continue;
    }

    if (arg.startsWith('--output=')) {
      output = arg.slice('--output='.length);
      if (!output) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --output.');
      continue;
    }

    if (arg === '--scope') {
      splitScopeOption = true;
      const scope = takeValue(args, i, arg, 'staged|all');
      i++;
      if (!['staged', 'all'].includes(scope)) {
        throw fail(ERROR_CATEGORIES.CONFIG, `Invalid split scope: "${scope}". Use staged or all.`);
      }
      if (inspect) inspectScope = scope;
      else if (planAction) planScope = scope;
      else if (generate) generateScope = scope;
      else if (splitCommand) split = scope;
      else previewScope = scope;
      continue;
    }

    if (arg.startsWith('--scope=')) {
      splitScopeOption = true;
      const scope = arg.slice('--scope='.length);
      if (!['staged', 'all'].includes(scope)) {
        throw fail(ERROR_CATEGORIES.CONFIG, `Invalid split scope: "${scope}". Use staged or all.`);
      }
      if (inspect) inspectScope = scope;
      else if (planAction) planScope = scope;
      else if (generate) generateScope = scope;
      else if (splitCommand) split = scope;
      else previewScope = scope;
      continue;
    }

    if (arg === '--file') {
      const value = takeValue(args, i, arg, 'path');
      if (policyAction) policyMessageFile = value;
      else splitPlanFile = value;
      i++;
      continue;
    }

    if (arg.startsWith('--file=')) {
      const value = arg.slice('--file='.length);
      if (!value) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --file.');
      if (policyAction) policyMessageFile = value;
      else splitPlanFile = value;
      continue;
    }

    if (arg === '--range') {
      policyRange = takeValue(args, i, arg, 'revision');
      i++;
      continue;
    }

    if (arg.startsWith('--range=')) {
      policyRange = arg.slice('--range='.length);
      if (!policyRange) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --range.');
      continue;
    }

    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }

    if (arg === '-y' || arg === '--yes') {
      yes = true;
      continue;
    }

    if (arg === '--allow-single-fallback') {
      allowSingleFallback = true;
      continue;
    }

    if (arg === '--reasoning') {
      cliReasoning = takeValue(args, i, arg, 'low|medium|high|xhigh|max');
      i++;
      continue;
    }

    if (arg.startsWith('--reasoning=')) {
      cliReasoning = arg.slice('--reasoning='.length);
      if (!cliReasoning) {
        throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --reasoning.');
      }
      continue;
    }

    if (arg === '--no-reasoning') {
      cliReasoning = 'off';
      continue;
    }

    if (arg === '-l' || arg === '--lang') {
      cliLang = takeValue(args, i, arg, 'zh|en');
      i++;
      continue;
    }

    if (arg.startsWith('--lang=')) {
      cliLang = arg.slice('--lang='.length);
      continue;
    }

    if (arg.startsWith('-l') && arg.length > 2) {
      cliLang = arg.slice(2);
      continue;
    }

    if (arg === '-p' || arg === '--provider') {
      cliProvider = takeValue(args, i, arg, 'name');
      i++;
      continue;
    }

    if (arg.startsWith('--provider=')) {
      cliProvider = arg.slice('--provider='.length);
      continue;
    }

    if (arg.startsWith('-p') && arg.length > 2) {
      cliProvider = arg.slice(2);
      continue;
    }

    if (arg === '-m' || arg === '--model') {
      cliModel = takeValue(args, i, arg, 'name');
      i++;
      continue;
    }

    if (arg.startsWith('--model=')) {
      cliModel = arg.slice('--model='.length);
      if (!cliModel) throw fail(ERROR_CATEGORIES.CONFIG, 'Missing value for --model.');
      continue;
    }

    if (arg.startsWith('-m') && arg.length > 2) {
      cliModel = arg.slice(2);
      continue;
    }

    if (!arg.startsWith('-')) {
      if (targetPath) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          `Unexpected extra argument: ${arg}. Use aicommit --help for usage.`,
        );
      }
      targetPath = arg;
    } else {
      throw fail(ERROR_CATEGORIES.CONFIG, `Unknown option: ${arg}. Use aicommit --help for usage.`);
    }
  }

  if (cwdOption && targetPath) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Specify either a target path or --cwd, not both.');
  }
  const effectiveTargetPath = cwdOption || targetPath;

  const reasoningLevels = ['off', ...REASONING_EFFORTS];
  if (cliReasoning && !reasoningLevels.includes(cliReasoning)) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `Invalid reasoning level: "${cliReasoning}". Use one of: ${reasoningLevels.join(', ')}`,
    );
  }
  if (!['text', 'json'].includes(output)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid output mode: "${output}". Use text or json.`);
  }
  if (cliHint && cliHint.length > 500) {
    throw fail(ERROR_CATEGORIES.CONFIG, '--hint must be at most 500 characters.');
  }
  if (offline && !doctor) {
    throw fail(ERROR_CATEGORIES.CONFIG, '--offline is only valid with "aicommit doctor".');
  }
  if (splitCommand) {
    if (splitCommand === 'apply' && !splitPlanFile && !planId) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'split apply requires --file=<path> or --plan=<id>.');
    }
    if (splitCommand === 'apply' && splitPlanFile && planId) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'Specify either --file or --plan, not both.');
    }
    if (splitCommand === 'run' || splitCommand === 'plan') {
      split ||= 'prompt';
      if (split === 'prompt' && yes) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'Non-interactive split requires an explicit scope: use --scope=staged or --scope=all.',
        );
      }
      if (splitCommand === 'run' && (splitPlanFile || planId)) {
        throw fail(ERROR_CATEGORIES.CONFIG, 'split run does not accept --file or --plan.');
      }
      if (splitCommand === 'plan' && planId) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'split plan does not accept --plan; omit --file to allocate a managed plan id.',
        );
      }
      if (splitCommand === 'plan') dryRun = true;
    } else if (splitCommand === 'apply') {
      if (split) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'split apply reads its scope from the plan; do not pass --scope.',
        );
      }
      if (
        cliProvider ||
        cliModel ||
        cliLang ||
        cliReasoning ||
        cliHint ||
        dryRun ||
        inlineMessage ||
        groupsJson ||
        readStdin
      ) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'split apply accepts only --file or --plan, --cwd, --yes, --output, and --debug.',
        );
      }
    } else {
      if (
        splitPlanFile ||
        planId ||
        split ||
        cliProvider ||
        cliModel ||
        cliLang ||
        cliReasoning ||
        cliHint ||
        dryRun ||
        inlineMessage ||
        groupsJson ||
        readStdin
      ) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          `split ${splitCommand} accepts only an optional path/--cwd, --yes, --output, and --debug.`,
        );
      }
    }
  }
  if (generate) {
    if (!generateScope) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'generate requires --scope=staged|all.');
    }
    if (planId) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        'generate does not accept --plan; omit --file to allocate a managed plan id.',
      );
    }
    if (splitCommand || allowSingleFallback || inlineMessage || groupsJson || readStdin) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'generate does not accept split or manual plan options.');
    }
    dryRun = true;
  }
  if (inspect) {
    if (
      cliProvider ||
      cliModel ||
      cliLang ||
      cliReasoning ||
      cliHint ||
      split ||
      splitCommand ||
      splitPlanFile ||
      planId ||
      inlineMessage ||
      groupsJson ||
      readStdin ||
      dryRun ||
      yes ||
      allowSingleFallback
    ) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        'inspect accepts only an optional path/--cwd, --scope, --output, and --debug.',
      );
    }
  }
  if (planAction) {
    if (
      cliProvider ||
      cliModel ||
      cliLang ||
      cliReasoning ||
      cliHint ||
      split ||
      splitCommand ||
      dryRun ||
      yes ||
      allowSingleFallback ||
      policyRange
    ) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        `plan ${planAction} does not accept generation or commit-execution flags.`,
      );
    }
    if (planAction === 'create') {
      if (planId) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan create does not accept --plan; omit --file to allocate a managed plan id.',
        );
      }
      const inputModes = [Boolean(inlineMessage), Boolean(groupsJson), Boolean(readStdin)].filter(
        Boolean,
      ).length;
      if (inputModes !== 1) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan create requires exactly one input: --message, --groups-json, or --stdin.',
        );
      }
    } else if (planAction === 'update') {
      if (planScope) {
        throw fail(ERROR_CATEGORIES.CONFIG, 'plan update reads its scope from the existing plan.');
      }
      if ((!splitPlanFile && !planId) || (splitPlanFile && planId)) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan update requires either --plan=<id> or --file=<path>.',
        );
      }
      const inputModes = [Boolean(inlineMessage), Boolean(groupsJson), Boolean(readStdin)].filter(
        Boolean,
      ).length;
      if (inputModes !== 1) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan update requires exactly one input: --message, --groups-json, or --stdin.',
        );
      }
    } else if (planAction === 'validate') {
      if (planScope || inlineMessage || groupsJson || readStdin) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan validate accepts only --plan or --file, --cwd, --output, and --debug.',
        );
      }
      if ((!splitPlanFile && !planId) || (splitPlanFile && planId)) {
        throw fail(
          ERROR_CATEGORIES.CONFIG,
          'plan validate requires either --plan=<id> or --file=<path>.',
        );
      }
    }
  }
  if (
    splitScopeOption &&
    !inspect &&
    !planAction &&
    !generate &&
    splitCommand &&
    !['run', 'plan'].includes(splitCommand)
  ) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--scope is only valid with inspect, dry-run, generate, plan create, split run, or split plan.',
    );
  }
  if (previewScope && !dryRun) {
    throw fail(ERROR_CATEGORIES.CONFIG, '--scope without a subcommand requires --dry-run.');
  }
  if (splitPlanFile && !generate && !planAction && !['plan', 'apply'].includes(splitCommand)) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--file is only valid with generate, apply, plan, policy check, or split plan/apply.',
    );
  }
  if (planId && !planAction && splitCommand !== 'apply') {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--plan is only valid with apply, split apply, plan update, or plan validate.',
    );
  }
  if ((inlineMessage || readStdin) && !planAction && policyAction !== 'check') {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--message and --stdin are only valid with "policy check" or "plan create|update".',
    );
  }
  if (groupsJson && !planAction) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--groups-json is only valid with "plan create" or "plan update".',
    );
  }
  if (allowSingleFallback && (splitCommand !== 'run' || !yes || dryRun)) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      '--allow-single-fallback requires non-dry-run "aicommit split run --yes".',
    );
  }
  if (
    configAction &&
    (cliLang ||
      cliReasoning ||
      cliHint ||
      split ||
      splitCommand ||
      splitPlanFile ||
      planId ||
      inlineMessage ||
      groupsJson ||
      readStdin ||
      dryRun ||
      yes)
  ) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      'config accepts only an optional path/--cwd, --provider, --model, --output, and --debug.',
    );
  }
  if (configAction === 'path' && (cliProvider || cliModel)) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'config path does not accept --provider or --model.');
  }
  if (
    policyAction &&
    (cliProvider ||
      cliModel ||
      cliLang ||
      cliReasoning ||
      cliHint ||
      split ||
      splitCommand ||
      planId ||
      groupsJson ||
      dryRun ||
      yes)
  ) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      'policy check accepts only an optional path/--cwd, --file, --message, --stdin, or --range, --output, and --debug.',
    );
  }
  if (!policyAction && policyRange) {
    throw fail(ERROR_CATEGORIES.CONFIG, '--range is only valid with "aicommit policy check".');
  }
  if (policyAction === 'check') {
    const sources = [
      Boolean(policyMessageFile),
      Boolean(inlineMessage),
      Boolean(readStdin),
      Boolean(policyRange),
    ].filter(Boolean).length;
    if (sources > 1) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        'policy check accepts at most one input: --file, --message, --stdin, or --range.',
      );
    }
  }
  if (
    doctor &&
    (targetPath ||
      cliLang ||
      cliReasoning ||
      cliHint ||
      split ||
      splitPlanFile ||
      planId ||
      inlineMessage ||
      groupsJson ||
      readStdin ||
      dryRun ||
      yes)
  ) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      'doctor accepts only --cwd, --provider, --model, --offline, --output, and --debug options.',
    );
  }
  if (
    update &&
    (effectiveTargetPath ||
      cliLang ||
      cliProvider ||
      cliModel ||
      cliReasoning ||
      cliHint ||
      split ||
      splitCommand ||
      splitPlanFile ||
      planId ||
      inlineMessage ||
      groupsJson ||
      readStdin ||
      dryRun ||
      yes ||
      configAction ||
      policyAction ||
      policyMessageFile ||
      policyRange)
  ) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'update accepts only --output and --debug options.');
  }

  return {
    targetPath: effectiveTargetPath,
    cliLang,
    cliProvider,
    cliModel,
    cliReasoning,
    cliHint,
    output,
    debug,
    split,
    splitCommand,
    generate,
    generateScope,
    previewScope,
    inspect,
    inspectScope,
    planAction,
    planScope,
    planId,
    inlineMessage,
    groupsJson,
    readStdin,
    splitPlanFile,
    dryRun,
    yes,
    allowSingleFallback,
    setup,
    update,
    doctor,
    offline,
    mcp: false,
    configAction,
    policyAction,
    policyMessageFile,
    policyRange,
    completionShell: null,
    help: false,
    version: false,
  };
}
