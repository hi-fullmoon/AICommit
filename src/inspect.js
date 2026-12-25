import { createHash } from 'node:crypto';

import chalk from 'chalk';

import { loadConfig } from './config.js';
import {
  applyCommitlintPolicy,
  DEFAULT_REPOSITORY_CONTEXT,
  detectCommitlintConstraints,
} from './context.js';
import { ERROR_CATEGORIES, fail } from './errors.js';
import {
  getBranch,
  getChangedFiles,
  getUnstagedFiles,
  getUntrackedFiles,
  hasHead,
  isGitRepo,
  isSensitiveFile,
  protectSensitiveDiff,
  readGit,
  unifiedArg,
} from './git.js';
import { captureChanges, needsAnalysis } from './change-analysis.js';
import { cleanupGitSpools } from './git-spool.js';
import { normalizeCommitPolicy } from './policy.js';
import {
  captureUntrackedSnapshots,
  getAllChangedFiles,
  getStagedChangedFiles,
  splitStatus,
} from './split.js';
import { sanitizeTerminalText } from './utils.js';

function normalizedPolicySummary(policy) {
  return {
    version: policy.version,
    types: [...policy.types],
    scope: {
      mode: policy.scope.mode,
      values: [...policy.scope.values],
      ...(policy.scope.disallowedValues?.length
        ? { disallowedValues: [...policy.scope.disallowedValues] }
        : {}),
    },
    subject: {
      maxLength: policy.subject.maxLength,
      ...(policy.subject.headerMaxLength
        ? { headerMaxLength: policy.subject.headerMaxLength }
        : {}),
    },
    body: { mode: policy.body.mode, maxLines: policy.body.maxLines },
    breakingChange: policy.breakingChange,
    language: policy.language,
    effectiveLanguage: policy.effectiveLanguage,
  };
}

function summarizeChangesList(list) {
  return list.map(({ status, path, addPaths }) => ({
    status,
    path,
    addPaths: Array.isArray(addPaths) ? [...addPaths] : [path],
  }));
}

function parseNumstatZ(output) {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  const parts = output.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    const match = entry.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!match) continue;
    files++;
    if (match[1] !== '-') additions += Number(match[1]);
    if (match[2] !== '-') deletions += Number(match[2]);
    // Rename/copy entries emit empty path after the second tab followed by two NUL-delimited paths.
    if (match[3] === '') i += 2;
  }
  return { files, additions, deletions };
}

function readDiffNumstat(commands, cwd) {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const args of commands) {
    const stats = parseNumstatZ(readGit(args, cwd));
    files += stats.files;
    additions += stats.additions;
    deletions += stats.deletions;
  }
  return { files, additions, deletions };
}

function renderInspectText(inspect) {
  console.log('\n  ' + chalk.cyan.bold('Repository inspection'));
  console.log('  ' + chalk.dim('─'.repeat(45)));
  console.log(
    `  Repo:      ${sanitizeTerminalText(inspect.repo.projectRoot)}` +
      (inspect.repo.branch ? ` (${sanitizeTerminalText(inspect.repo.branch)})` : ''),
  );
  console.log(
    `  Changes:   staged=${inspect.changes.counts.staged}, unstaged=${inspect.changes.counts.unstaged}, untracked=${inspect.changes.counts.untracked}`,
  );
  console.log(
    `  Policy:    v${inspect.policy.version} (${inspect.policy.effectiveLanguage}; types=${inspect.policy.types.join(',')})`,
  );
  console.log(
    `  Sensitive: ${inspect.sensitive.detected ? chalk.yellow(`${inspect.sensitive.count} finding(s)`) : chalk.green('none')}`,
  );
  console.log(`  Split:     ${inspect.split.state}`);
  console.log(
    `  Large:     strategy=${inspect.largeChange.strategy}, single=${inspect.largeChange.wouldTriggerSingle}, split=${inspect.largeChange.wouldTriggerSplit}\n`,
  );
}

export async function runInspect({
  cwd = process.cwd(),
  scope = null,
  machineOutput = false,
} = {}) {
  const loaded = await loadConfig(null, { resolveCredentials: false, cwd });
  const { config, projectRoot, teamPolicyPath } = loaded;
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${cwd}`, {
      nextAction: 'Run inside a Git repository or pass --cwd=<repo-path>.',
    });
  }

  const head = hasHead(projectRoot);
  const headSha = head ? readGit(['rev-parse', 'HEAD'], projectRoot).trim() : null;
  const branch = getBranch(projectRoot) || null;

  const staged = getStagedChangedFiles(projectRoot);
  const unstaged = getUnstagedFiles(projectRoot);
  const untracked = getUntrackedFiles(projectRoot).map((path) => ({
    status: '?',
    path,
    addPaths: [path],
  }));
  const allChanges = getAllChangedFiles(projectRoot);

  const u = unifiedArg(config.diffContextLines);
  const stagedStats = staged.length
    ? readDiffNumstat([['diff', '--numstat', '-z', '--staged']], projectRoot)
    : { files: 0, additions: 0, deletions: 0 };
  const allStats = allChanges.length
    ? readDiffNumstat(
        head
          ? [['diff', '--numstat', '-z', 'HEAD']]
          : [
              ['diff', '--numstat', '-z', '--cached'],
              ['diff', '--numstat', '-z'],
            ],
        projectRoot,
      )
    : { files: 0, additions: 0, deletions: 0 };

  const commitlintConfig = teamPolicyPath
    ? DEFAULT_REPOSITORY_CONTEXT.commitlint
    : config.repositoryContext?.commitlint || DEFAULT_REPOSITORY_CONTEXT.commitlint;
  const constraints = detectCommitlintConstraints(projectRoot, commitlintConfig);
  const effectivePolicy = normalizeCommitPolicy(
    applyCommitlintPolicy(config.commitPolicy, constraints, config.language),
    config.language,
  );
  const policyDoc = normalizedPolicySummary(effectivePolicy);
  const policyFingerprint = createHash('sha256').update(JSON.stringify(policyDoc)).digest('hex');

  // Scan sensitive signals and assess large-change strategy in a single bounded pass.
  const scanScope = scope || 'all';
  const targetFiles = scanScope === 'staged' ? staged : allChanges;
  const sensitivePaths = targetFiles
    .flatMap((file) => file.addPaths || [file.path])
    .filter(isSensitiveFile)
    .map((path) => `sensitive file: ${path}`);
  const untrackedScan =
    scanScope === 'all' && untracked.length
      ? captureUntrackedSnapshots(projectRoot, allChanges, config.stripFiles)
      : { findings: [] };

  let captured;
  try {
    captured = targetFiles.length
      ? captureChanges(
          scanScope === 'staged'
            ? [['diff', u, '--staged']]
            : head
              ? [['diff', u, 'HEAD']]
              : [
                  ['diff', u, '--cached'],
                  ['diff', u],
                ],
          projectRoot,
          targetFiles,
          config,
          { split: scanScope === 'all' },
        )
      : { diff: '', manifest: [], stats: { files: 0, additions: 0, deletions: 0 }, findings: [] };

    const protectedDiff = captured.diff ? protectSensitiveDiff(captured.diff) : { findings: [] };
    const allFindings = [
      ...new Set([
        ...protectedDiff.findings,
        ...sensitivePaths,
        ...untrackedScan.findings,
        ...(captured.findings || []),
      ]),
    ];
    const splitReport = splitStatus(projectRoot);
    const inspect = {
      repo: {
        projectRoot,
        branch,
        head: headSha,
        unborn: !head,
      },
      changes: {
        staged: summarizeChangesList(staged),
        unstaged: summarizeChangesList(unstaged),
        untracked: summarizeChangesList(untracked),
        all: summarizeChangesList(allChanges),
        counts: {
          staged: staged.length,
          unstaged: unstaged.length,
          untracked: untracked.length,
          all: allChanges.length,
        },
      },
      diffStats: {
        staged: stagedStats,
        all: allStats,
      },
      policy: {
        ...policyDoc,
        policyFingerprint,
        teamPolicyPath,
        commitlintSource: constraints?.path || null,
      },
      sensitive: {
        scope: scanScope,
        detected: allFindings.length > 0,
        count: allFindings.length,
        findings: allFindings,
      },
      split: splitReport.data.split,
      largeChange: {
        strategy: config.largeChange?.strategy || 'auto',
        wouldTriggerSingle: targetFiles.length ? needsAnalysis(captured, config, false) : false,
        wouldTriggerSplit: targetFiles.length ? needsAnalysis(captured, config, true) : false,
      },
    };

    if (!machineOutput) renderInspectText(inspect);

    return {
      exitReason: 'inspect_ok',
      committed: false,
      commitState: splitReport.commitState,
      commitSha: headSha,
      scope: scanScope,
      changeCount: scanScope === 'staged' ? getChangedFiles(projectRoot).length : allChanges.length,
      data: {
        inspect,
        split: splitReport.data.split,
      },
    };
  } finally {
    cleanupGitSpools();
  }
}
