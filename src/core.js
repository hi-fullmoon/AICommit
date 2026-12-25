import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  analysisConfig,
  analyzeChanges,
  captureChanges,
  needsAnalysis,
  summarizeChanges,
} from './change-analysis.js';
import { createAnalysisCache } from './analysis-cache.js';
import { generateCommitMessage } from './api.js';
import { getProjectRoot, loadConfig } from './config.js';
import { applyCommitlintPolicy, collectRepositoryContext } from './context.js';
import { runDoctor } from './doctor.js';
import { ERROR_CATEGORIES, fail } from './errors.js';
import { cleanupGitSpools } from './git-spool.js';
import {
  condenseDiff,
  createIndexTransaction,
  getChangedFiles,
  getDiffStat,
  getIndexFingerprint,
  hasHead,
  isGitRepo,
  protectSensitiveDiff,
  readGit,
  runGit,
  stripLockFileContent,
  unifiedArg,
} from './git.js';
import { runInspect } from './inspect.js';
import { createManualPlan, updateExistingPlan, validateExistingPlan } from './plan-command.js';
import { allocateManagedPlan, resolvePlanTarget } from './plan-store.js';
import { normalizeCommitPolicy } from './policy.js';
import { runPolicyCommand } from './policy-command.js';
import { detectProviderType, REASONING_EFFORTS } from './providers.js';
import { createSplitPlanArtifact, writeSplitPlanArtifact } from './split-plan.js';
import {
  abortSplit,
  applySplitPlan,
  getAllChangedFiles,
  getSplitStateFingerprint,
  getStagedChangedFiles,
  resumeSplit,
  safeExportPlanPath,
  splitFlow,
  splitStatus,
} from './split.js';

async function resolveWorkingDir(cwd = process.cwd()) {
  if (cwd !== undefined && cwd !== null && (typeof cwd !== 'string' || !cwd.trim())) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'cwd must be a non-empty directory path string.');
  }
  const resolved = resolve(cwd || process.cwd());
  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    throw fail(ERROR_CATEGORIES.CONFIG, `'${cwd}' is not a valid directory.`);
  }
  return resolved;
}

let consoleMuteDepth = 0;
let savedConsoleLog = null;

async function withMutedConsoleLog(fn) {
  if (consoleMuteDepth === 0) {
    savedConsoleLog = console.log;
    console.log = () => {};
  }
  consoleMuteDepth++;
  try {
    return await fn();
  } finally {
    consoleMuteDepth--;
    if (consoleMuteDepth === 0 && savedConsoleLog !== null) {
      console.log = savedConsoleLog;
      savedConsoleLog = null;
    }
  }
}

function applyGenerationOverrides(
  config,
  { lang = null, reasoning = null, hint = null, teamPolicyPath = null } = {},
) {
  if (lang && teamPolicyPath) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `lang override cannot override the repository team policy at ${teamPolicyPath}.`,
    );
  }
  if (lang) {
    if (lang !== 'zh' && lang !== 'en') {
      throw fail(ERROR_CATEGORIES.CONFIG, `Invalid language: "${lang}". Use "zh" or "en".`);
    }
    config.language = lang;
    config.commitPolicy = { ...config.commitPolicy, language: lang };
  }
  if (reasoning) {
    const allowed = ['off', ...REASONING_EFFORTS];
    if (!allowed.includes(reasoning)) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        `Invalid reasoning level: "${reasoning}". Use one of: ${allowed.join(', ')}`,
      );
    }
    if (reasoning === 'off') {
      config.reasoning = { ...config.reasoning, mode: 'off' };
    } else {
      config.reasoning = { ...config.reasoning, mode: 'on', effort: reasoning };
    }
  }
  if (hint) {
    if (typeof hint !== 'string' || hint.length > 500) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'hint must be a string of at most 500 characters.');
    }
    config.hint = hint;
  }
}

export async function inspectRepo({ cwd = process.cwd(), scope = null } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  if (scope !== null && scope !== undefined && !['staged', 'all'].includes(scope)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid inspect scope: "${scope}". Use staged or all.`);
  }
  return runInspect({ cwd: effectiveCwd, scope, machineOutput: true });
}

export async function diagnose({
  cwd = process.cwd(),
  provider = null,
  model = null,
  offline = false,
} = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  return withMutedConsoleLog(() =>
    runDoctor(provider, model, { offline: Boolean(offline), cwd: effectiveCwd }),
  );
}

export async function checkPolicy({
  cwd = process.cwd(),
  message = null,
  messageFile = null,
  range = null,
} = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  const sources = [
    message !== null && message !== undefined,
    Boolean(messageFile),
    Boolean(range),
  ].filter(Boolean).length;
  if (sources > 1) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      'checkPolicy accepts at most one input: message, messageFile, or range.',
    );
  }
  return runPolicyCommand('check', {
    cwd: effectiveCwd,
    message: message ?? null,
    messageFile: messageFile ?? null,
    range: range ?? null,
    machineOutput: true,
  });
}

export async function createPlan({
  cwd = process.cwd(),
  scope = 'staged',
  message = null,
  groups = null,
  file = null,
} = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  return createManualPlan({
    cwd: effectiveCwd,
    scope,
    message,
    groups,
    file,
    machineOutput: true,
  });
}

export async function updatePlan({
  cwd = process.cwd(),
  planId = null,
  file = null,
  message = null,
  groups = null,
} = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  return updateExistingPlan({
    cwd: effectiveCwd,
    planId,
    file,
    message,
    groups,
    machineOutput: true,
  });
}

export async function validatePlan({ cwd = process.cwd(), planId = null, file = null } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  return validateExistingPlan({
    cwd: effectiveCwd,
    planId,
    file,
    machineOutput: true,
  });
}

export async function generateCommitPlan({
  cwd = process.cwd(),
  scope = 'staged',
  provider = null,
  model = null,
  lang = null,
  reasoning = null,
  hint = null,
  file = null,
} = {}) {
  if (!['staged', 'all'].includes(scope)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid generate scope: "${scope}". Use staged or all.`);
  }
  const effectiveCwd = await resolveWorkingDir(cwd);
  const loaded = await loadConfig(provider, { model, cwd: effectiveCwd });
  const { config, projectRoot, providerName, teamPolicyPath } = loaded;
  applyGenerationOverrides(config, { lang, reasoning, hint, teamPolicyPath });
  const selectedProvider = providerName || detectProviderType(config.apiUrl, config.providerType);

  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`, {
      nextAction: 'Pass a valid Git repository path in cwd.',
    });
  }

  const changes =
    scope === 'staged' ? getStagedChangedFiles(projectRoot) : getAllChangedFiles(projectRoot);
  if (!changes.length) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `No ${scope} changes to generate a plan for.`, {
      code: scope === 'staged' ? 'no_staged_changes' : 'no_changes',
      nextAction:
        scope === 'staged'
          ? 'Stage changes with git add or pass scope="all".'
          : 'Make repository changes before generating a plan.',
    });
  }

  const head = hasHead(projectRoot);
  const baseHead = head ? readGit(['rev-parse', 'HEAD'], projectRoot).trim() : null;
  const fingerprint = getSplitStateFingerprint(projectRoot, head, changes, scope);

  let planId = null;
  let targetFile;
  if (file) {
    targetFile = safeExportPlanPath(projectRoot, resolve(effectiveCwd, file));
  } else {
    const managed = await allocateManagedPlan(projectRoot);
    planId = managed.planId;
    targetFile = managed.path;
  }

  let indexTransaction = null;
  const warnings = [];
  try {
    if (scope === 'all') {
      indexTransaction = createIndexTransaction(projectRoot);
      try {
        runGit(['add', '-A'], projectRoot);
        indexTransaction.markOwned();
      } catch (err) {
        indexTransaction.restore({ force: true });
        indexTransaction = null;
        throw fail(ERROR_CATEGORIES.GIT_STATE, `Failed to stage plan snapshot: ${err.message}`, {
          cause: err,
        });
      }
    }

    const plannedIndexFingerprint = getIndexFingerprint(projectRoot);
    const stagedFiles = getChangedFiles(projectRoot);
    const captured = captureChanges(
      [['diff', unifiedArg(config.diffContextLines), '--staged']],
      projectRoot,
      getStagedChangedFiles(projectRoot),
      config,
    );
    const diff = captured.diff || '';
    if (getIndexFingerprint(projectRoot) !== plannedIndexFingerprint) {
      throw fail(
        ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
        'The staged changes are being modified concurrently; generation aborted.',
      );
    }

    const contextReport = collectRepositoryContext(
      projectRoot,
      stagedFiles,
      config.repositoryContext,
    );
    config.commitPolicy = applyCommitlintPolicy(
      config.commitPolicy,
      contextReport.constraints,
      config.language,
    );
    config.repositoryContextText = contextReport.text;
    warnings.push(...contextReport.warnings);

    const protectedInput = protectSensitiveDiff(diff);
    protectedInput.findings = [...new Set([...protectedInput.findings, ...captured.findings])];
    let diffForModel = diff;
    if (protectedInput.findings.length) {
      if (scope === 'all') {
        throw fail(
          ERROR_CATEGORIES.SENSITIVE_DATA,
          'Non-interactive generate --scope=all refuses sensitive content; review and stage intended files explicitly.',
          {
            code: 'sensitive_all_scope',
            nextAction: 'Remove or unstage sensitive files, then inspect the repository again.',
          },
        );
      }
      warnings.push('Sensitive data was detected and protected before the provider request.');
      diffForModel = protectedInput.diff;
    }

    const large = needsAnalysis(captured, config);
    const strippedDiff = stripLockFileContent(diffForModel, config.stripFiles);
    let { diff: modelDiff, truncated } = large
      ? { diff: '', truncated: false }
      : condenseDiff(
          strippedDiff,
          config.maxDiffChars,
          () => getDiffStat(projectRoot),
          config.maxFileDiffChars,
        );
    let analysis = null;
    let generationConfig = config;
    let persistentAnalysisCache = null;

    if (large) {
      generationConfig = analysisConfig(config);
      persistentAnalysisCache = createAnalysisCache({
        projectRoot,
        snapshotFingerprint: plannedIndexFingerprint,
        config: generationConfig,
        protect: true,
      });
      generationConfig.analysisBudget.startRound();
      try {
        const analyzedFacts = await analyzeChanges(
          generationConfig,
          captured,
          true,
          null,
          null,
          persistentAnalysisCache,
        );
        modelDiff =
          analyzedFacts.summary || (await summarizeChanges(generationConfig, analyzedFacts.facts));
        analysis = analyzedFacts;
        if (analysis.coverage.strategy === 'auto') {
          warnings.push(
            'Large changes were summarized locally with selected excerpts; content was not fully analyzed.',
          );
        }
      } finally {
        generationConfig.analysisBudget.endRound();
      }
    } else if (truncated) {
      warnings.push('The diff was condensed to fit the configured provider input limit.');
    }

    if (large) generationConfig.analysisBudget.startRound();
    let result;
    try {
      result = await generateCommitMessage(generationConfig, modelDiff, 0, '', null);
    } finally {
      if (large) generationConfig.analysisBudget.endRound();
    }
    persistentAnalysisCache?.clear();

    const usage = large ? generationConfig.analysisBudget.snapshot().usage : result.usage;
    const elapsed = large ? generationConfig.analysisBudget.snapshot().elapsedMs : result.elapsed;
    for (const warning of result.qualityWarnings || []) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }

    const restored = indexTransaction ? indexTransaction.restore() : true;
    indexTransaction = null;
    if (!restored) {
      throw fail(
        ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
        'The Git index changed while generating a commit plan; no plan was written.',
      );
    }

    const finalHead = hasHead(projectRoot)
      ? readGit(['rev-parse', 'HEAD'], projectRoot).trim()
      : null;
    const finalFingerprint = getSplitStateFingerprint(
      projectRoot,
      hasHead(projectRoot),
      undefined,
      scope,
    );
    if (finalFingerprint !== fingerprint || finalHead !== baseHead) {
      throw fail(
        ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
        'Repository changes changed while generating a commit plan; no plan was written.',
      );
    }

    const effectivePolicy = normalizeCommitPolicy(config.commitPolicy, config.language);
    const plan = [{ message: result.message, files: changes.map((change) => change.path) }];
    const artifact = createSplitPlanArtifact({
      scope,
      baseHead,
      fingerprint,
      language: effectivePolicy.effectiveLanguage,
      commitPolicy: effectivePolicy,
      changes,
      groups: plan,
    });
    const planFile = await writeSplitPlanArtifact(targetFile, artifact);
    const data = {
      ...(planId ? { planId } : {}),
      ...(analysis
        ? {
            analysis: { ...analysis.coverage, ...generationConfig.analysisBudget.snapshot() },
          }
        : {}),
    };

    return {
      message: result.message,
      plan,
      planFile,
      scope,
      changeCount: changes.length,
      provider: selectedProvider,
      model: config.modelId,
      latencyMs: elapsed,
      usage,
      warnings,
      exitReason: 'dry_run',
      ...(Object.keys(data).length ? { data } : {}),
      committed: false,
      edited: false,
      rewrites: result.corrections || 0,
    };
  } finally {
    if (indexTransaction) {
      indexTransaction.restore();
    }
    cleanupGitSpools();
  }
}

export async function generateSplitPlanArtifact({
  cwd = process.cwd(),
  scope = 'staged',
  provider = null,
  model = null,
  lang = null,
  reasoning = null,
  hint = null,
  file = null,
} = {}) {
  if (!['staged', 'all'].includes(scope)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid split scope: "${scope}". Use staged or all.`);
  }
  const effectiveCwd = await resolveWorkingDir(cwd);
  const loaded = await loadConfig(provider, { model, cwd: effectiveCwd });
  const { config, projectRoot, providerName, teamPolicyPath } = loaded;
  applyGenerationOverrides(config, { lang, reasoning, hint, teamPolicyPath });
  const selectedProvider = providerName || detectProviderType(config.apiUrl, config.providerType);

  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`, {
      nextAction: 'Pass a valid Git repository path in cwd.',
    });
  }

  let exportPlanPath = file ? safeExportPlanPath(projectRoot, resolve(effectiveCwd, file)) : null;
  let exportPlanId = null;
  if (!exportPlanPath) {
    const managed = await allocateManagedPlan(projectRoot);
    exportPlanPath = managed.path;
    exportPlanId = managed.planId;
  }

  try {
    return await withMutedConsoleLog(() =>
      splitFlow(config, projectRoot, {
        scope,
        dryRun: true,
        yes: true,
        machineOutput: true,
        provider: selectedProvider,
        exportPlanPath,
        exportPlanId,
      }),
    );
  } finally {
    cleanupGitSpools();
  }
}

export async function applyPlan({ cwd = process.cwd(), planId = null, file = null } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  const projectRoot = getProjectRoot(effectiveCwd);
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`, {
      nextAction: 'Pass a valid Git repository path in cwd.',
    });
  }
  const target = resolvePlanTarget(projectRoot, { file, planId, cwd: effectiveCwd });
  return withMutedConsoleLog(() =>
    applySplitPlan(projectRoot, target.path, {
      yes: true,
      machineOutput: true,
      planId: target.planId,
    }),
  );
}

export async function getSplitStatus({ cwd = process.cwd() } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  const projectRoot = getProjectRoot(effectiveCwd);
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`);
  }
  return splitStatus(projectRoot);
}

export async function resumeSplitTransaction({ cwd = process.cwd() } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  const projectRoot = getProjectRoot(effectiveCwd);
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`);
  }
  return withMutedConsoleLog(() => resumeSplit(projectRoot, { yes: true, machineOutput: true }));
}

export async function abortSplitTransaction({ cwd = process.cwd() } = {}) {
  const effectiveCwd = await resolveWorkingDir(cwd);
  const projectRoot = getProjectRoot(effectiveCwd);
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${effectiveCwd}`);
  }
  return withMutedConsoleLog(() => abortSplit(projectRoot, { yes: true, machineOutput: true }));
}
