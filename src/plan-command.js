import { resolve } from 'node:path';

import chalk from 'chalk';

import { captureChanges } from './change-analysis.js';
import { loadConfig } from './config.js';
import {
  applyCommitlintPolicy,
  DEFAULT_REPOSITORY_CONTEXT,
  detectCommitlintConstraints,
} from './context.js';
import { ERROR_CATEGORIES, fail } from './errors.js';
import { cleanupGitSpools } from './git-spool.js';
import {
  hasHead,
  isGitRepo,
  isSensitiveFile,
  protectSensitiveDiff,
  readGit,
  unifiedArg,
} from './git.js';
import { normalizeCommitPolicy } from './policy.js';
import { allocateManagedPlan, replacePlanArtifact, resolvePlanTarget } from './plan-store.js';
import { assertNoSplitCheckpoint } from './split-checkpoint.js';
import {
  createSplitPlanArtifact,
  readSplitPlanArtifact,
  writeSplitPlanArtifact,
} from './split-plan.js';
import {
  captureUntrackedSnapshots,
  getAllChangedFiles,
  getSplitChangedFiles,
  getSplitStateFingerprint,
  getStagedChangedFiles,
  safeExportPlanPath,
} from './split.js';
import { sanitizeTerminalText } from './utils.js';

const MAX_STDIN_JSON_BYTES = 16 * 1024 * 1024;

function canonicalChanges(changes) {
  return [...changes]
    .map((change) => ({
      status: change.status,
      path: change.path,
      addPaths: [...change.addPaths],
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

async function readStdinJson() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_STDIN_JSON_BYTES) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'Plan JSON input on stdin exceeds 16 MiB.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Expected JSON plan payload on stdin, got empty input.');
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Failed to parse plan JSON from stdin: ${err.message}`, {
      cause: err,
    });
  }
}

function parseGroupsInput({ message = null, groups = null, groupsJson = null }) {
  if (groups !== null && groups !== undefined) {
    if (!Array.isArray(groups) || !groups.length) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'Plan groups must be a non-empty array.');
    }
    return { mode: 'groups', groups };
  }
  if (groupsJson !== null && groupsJson !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(groupsJson);
    } catch (err) {
      throw fail(ERROR_CATEGORIES.CONFIG, `Invalid --groups-json payload: ${err.message}`, {
        cause: err,
      });
    }
    const list = Array.isArray(parsed) ? parsed : parsed?.groups;
    if (!Array.isArray(list) || !list.length) {
      throw fail(
        ERROR_CATEGORIES.CONFIG,
        '--groups-json must be a non-empty JSON array or an object with a non-empty "groups" array.',
      );
    }
    return { mode: 'groups', groups: list };
  }
  if (typeof message === 'string' && message.trim()) {
    return { mode: 'message', message };
  }
  throw fail(
    ERROR_CATEGORIES.CONFIG,
    'Provide a commit message (--message) or group assignments (--groups-json or --stdin).',
  );
}

async function resolveInputPayload({
  message = null,
  groups = null,
  groupsJson = null,
  stdin = false,
}) {
  if (stdin) {
    const payload = await readStdinJson();
    if (Array.isArray(payload)) return { mode: 'groups', groups: payload };
    if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.groups)) return { mode: 'groups', groups: payload.groups };
      if (typeof payload.message === 'string' && payload.message.trim()) {
        return { mode: 'message', message: payload.message };
      }
    }
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      'Stdin JSON must be a groups array, { "groups": [...] }, or { "message": "..." }.',
    );
  }
  return parseGroupsInput({ message, groups, groupsJson });
}

function resolveEffectivePolicy(config, projectRoot, teamPolicyPath = null) {
  const commitlintConfig = teamPolicyPath
    ? DEFAULT_REPOSITORY_CONTEXT.commitlint
    : config.repositoryContext?.commitlint || DEFAULT_REPOSITORY_CONTEXT.commitlint;
  const constraints = detectCommitlintConstraints(projectRoot, commitlintConfig);
  const effective = applyCommitlintPolicy(config.commitPolicy, constraints, config.language);
  const policy = normalizeCommitPolicy(effective, config.language);
  return { policy, commitlintSource: constraints?.path || null };
}

function scanSensitiveScope(projectRoot, head, scope, changes, config) {
  const u = unifiedArg(config.diffContextLines);
  const commands =
    scope === 'staged'
      ? [['diff', u, '--staged']]
      : head
        ? [['diff', u, 'HEAD']]
        : [
            ['diff', u, '--cached'],
            ['diff', u],
          ];
  try {
    const captured = captureChanges(commands, projectRoot, changes, config, {
      split: scope === 'all',
    });
    const protectedDiff = captured.diff ? protectSensitiveDiff(captured.diff) : { findings: [] };
    const sensitivePaths = changes
      .flatMap((file) => file.addPaths || [file.path])
      .filter(isSensitiveFile)
      .map((path) => `sensitive file: ${path}`);
    const untracked =
      scope === 'all'
        ? captureUntrackedSnapshots(projectRoot, changes, config.stripFiles)
        : { findings: [] };
    return [
      ...new Set([
        ...protectedDiff.findings,
        ...(captured.findings || []),
        ...sensitivePaths,
        ...untracked.findings,
      ]),
    ];
  } finally {
    cleanupGitSpools();
  }
}

export async function createManualPlan({
  cwd = process.cwd(),
  scope = 'staged',
  message = null,
  groups = null,
  groupsJson = null,
  stdin = false,
  file = null,
  machineOutput = false,
} = {}) {
  if (!['staged', 'all'].includes(scope)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid plan scope: "${scope}". Use staged or all.`);
  }
  const loaded = await loadConfig(null, { resolveCredentials: false, cwd });
  const { config, projectRoot, teamPolicyPath } = loaded;
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${cwd}`, {
      nextAction: 'Run inside a Git repository or pass --cwd=<repo-path>.',
    });
  }
  try {
    assertNoSplitCheckpoint(projectRoot);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Cannot create a new plan: ${err.message}`, {
      cause: err,
      code: 'split_checkpoint_pending',
      nextAction: 'aicommit split status --output=json',
    });
  }

  const changes =
    scope === 'staged' ? getStagedChangedFiles(projectRoot) : getAllChangedFiles(projectRoot);
  if (!changes.length) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `No ${scope} changes to create a plan for.`, {
      code: scope === 'staged' ? 'no_staged_changes' : 'no_changes',
      nextAction:
        scope === 'staged'
          ? 'Stage changes with git add or pass --scope=all.'
          : 'Make repository changes before creating a plan.',
    });
  }

  const head = hasHead(projectRoot);
  const baseHead = head ? readGit(['rev-parse', 'HEAD'], projectRoot).trim() : null;
  const fingerprint = getSplitStateFingerprint(projectRoot, head, changes, scope);

  const sensitiveFindings = scanSensitiveScope(projectRoot, head, scope, changes, config);
  if (sensitiveFindings.length) {
    throw fail(
      ERROR_CATEGORIES.SENSITIVE_DATA,
      `Refusing to create a plan for sensitive content: ${sensitiveFindings.join('; ')}`,
      {
        code: 'sensitive_data_blocked',
        nextAction:
          'Remove or unstage sensitive files/secrets, then re-run aicommit inspect --output=json.',
        data: { findings: sensitiveFindings },
      },
    );
  }

  const payload = await resolveInputPayload({ message, groups, groupsJson, stdin });
  const rawGroups =
    payload.mode === 'message'
      ? [{ message: payload.message, files: changes.map((change) => change.path) }]
      : payload.groups;

  const { policy } = resolveEffectivePolicy(config, projectRoot, teamPolicyPath);
  let artifact;
  try {
    artifact = createSplitPlanArtifact({
      scope,
      baseHead,
      fingerprint,
      language: policy.effectiveLanguage,
      commitPolicy: policy,
      changes,
      groups: rawGroups,
      hunkMode: false,
    });
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid plan: ${err.message}`, {
      cause: err,
      code: 'invalid_plan',
      nextAction: 'Fix message policy violations or file assignments and retry plan create.',
    });
  }

  // Re-verify repository state immediately before writing.
  if (getSplitStateFingerprint(projectRoot, head, undefined, scope) !== fingerprint) {
    throw fail(
      ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
      'Repository state changed while creating the plan; no plan was written.',
      {
        nextAction: 'Re-run aicommit inspect --output=json and create the plan again.',
      },
    );
  }

  let planId = null;
  let targetPath;
  if (file) {
    targetPath = safeExportPlanPath(projectRoot, resolve(cwd, file));
  } else {
    const managed = await allocateManagedPlan(projectRoot);
    planId = managed.planId;
    targetPath = managed.path;
  }

  let writtenPath;
  try {
    writtenPath = await writeSplitPlanArtifact(targetPath, artifact);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, err.message, { cause: err });
  }

  if (!machineOutput) {
    console.log(
      '\n  ' +
        chalk.green('✓') +
        chalk.dim(
          ` Plan created (${artifact.groups.length} group(s), scope: ${scope}): ${sanitizeTerminalText(
            planId || writtenPath,
          )}\n`,
        ),
    );
  }

  return {
    message: artifact.groups.length === 1 ? artifact.groups[0].message : null,
    plan: artifact.groups,
    planFile: writtenPath,
    scope,
    changeCount: changes.length,
    warnings: [],
    exitReason: 'plan_created',
    committed: false,
    data: {
      ...(planId ? { planId } : {}),
      fingerprint,
      baseHead,
    },
  };
}

export async function updateExistingPlan({
  cwd = process.cwd(),
  planId = null,
  file = null,
  message = null,
  groups = null,
  groupsJson = null,
  stdin = false,
  machineOutput = false,
} = {}) {
  const loadedConfig = await loadConfig(null, { resolveCredentials: false, cwd });
  const { config, projectRoot, teamPolicyPath } = loadedConfig;
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${cwd}`, {
      nextAction: 'Run inside a Git repository or pass --cwd=<repo-path>.',
    });
  }
  const target = resolvePlanTarget(projectRoot, { file, planId, cwd });
  if (!target.managed) {
    safeExportPlanPath(projectRoot, target.path);
  }
  let existing;
  try {
    existing = await readSplitPlanArtifact(target.path);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, err.message, { cause: err });
  }
  const prev = existing.artifact;
  const head = hasHead(projectRoot);
  const currentHead = head ? readGit(['rev-parse', 'HEAD'], projectRoot).trim() : null;
  const currentChanges = getSplitChangedFiles(projectRoot, prev.scope);
  const currentFingerprint = getSplitStateFingerprint(
    projectRoot,
    head,
    currentChanges,
    prev.scope,
  );
  if (
    currentHead !== prev.baseHead ||
    JSON.stringify(canonicalChanges(currentChanges)) !==
      JSON.stringify(canonicalChanges(prev.changes)) ||
    currentFingerprint !== prev.fingerprint
  ) {
    throw fail(
      ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
      'Repository changes no longer match the plan snapshot; regenerate or recreate the plan.',
      {
        nextAction: 'aicommit inspect --output=json',
      },
    );
  }

  const payload = await resolveInputPayload({ message, groups, groupsJson, stdin });
  const nextGroups =
    payload.mode === 'message'
      ? [{ message: payload.message, files: prev.changes.map((change) => change.path) }]
      : payload.groups;

  const { policy } = resolveEffectivePolicy(config, projectRoot, teamPolicyPath);
  let updated;
  try {
    updated = createSplitPlanArtifact({
      scope: prev.scope,
      baseHead: prev.baseHead,
      fingerprint: prev.fingerprint,
      language: policy.effectiveLanguage,
      commitPolicy: policy,
      changes: prev.changes,
      groups: nextGroups,
      hunkMode: prev.hunkMode,
    });
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Invalid plan update: ${err.message}`, {
      cause: err,
      code: 'invalid_plan',
      nextAction: 'Fix message policy violations or file assignments and retry plan update.',
    });
  }

  const writtenPath = await replacePlanArtifact(existing.path, updated);
  if (!machineOutput) {
    console.log(
      '\n  ' +
        chalk.green('✓') +
        chalk.dim(
          ` Plan updated (${updated.groups.length} group(s)): ${sanitizeTerminalText(
            target.planId || writtenPath,
          )}\n`,
        ),
    );
  }

  return {
    message: updated.groups.length === 1 ? updated.groups[0].message : null,
    plan: updated.groups,
    planFile: writtenPath,
    scope: updated.scope,
    changeCount: updated.changes.length,
    warnings: [],
    exitReason: 'plan_updated',
    committed: false,
    data: {
      ...(target.planId ? { planId: target.planId } : {}),
      fingerprint: updated.fingerprint,
      baseHead: updated.baseHead,
    },
  };
}

export async function validateExistingPlan({
  cwd = process.cwd(),
  planId = null,
  file = null,
  machineOutput = false,
} = {}) {
  const loadedConfig = await loadConfig(null, { resolveCredentials: false, cwd });
  const { config, projectRoot, teamPolicyPath } = loadedConfig;
  if (!isGitRepo(projectRoot)) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Not a git repository: ${cwd}`, {
      nextAction: 'Run inside a Git repository or pass --cwd=<repo-path>.',
    });
  }
  const target = resolvePlanTarget(projectRoot, { file, planId, cwd });
  let loaded;
  try {
    loaded = await readSplitPlanArtifact(target.path);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, err.message, { cause: err });
  }
  const { artifact } = loaded;
  const { policy } = resolveEffectivePolicy(config, projectRoot, teamPolicyPath);
  try {
    createSplitPlanArtifact({
      scope: artifact.scope,
      baseHead: artifact.baseHead,
      fingerprint: artifact.fingerprint,
      language: policy.effectiveLanguage,
      commitPolicy: policy,
      changes: artifact.changes,
      groups: artifact.groups,
      hunkMode: artifact.hunkMode,
      createdAt: artifact.createdAt,
    });
  } catch (err) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `Plan violates effective repository policy: ${err.message}`,
      {
        cause: err,
        code: 'policy_violation',
        nextAction: 'Update the plan messages with aicommit plan update or recreate the plan.',
      },
    );
  }

  const head = hasHead(projectRoot);
  const currentHead = head ? readGit(['rev-parse', 'HEAD'], projectRoot).trim() : null;
  const currentChanges = getSplitChangedFiles(projectRoot, artifact.scope);
  const currentFingerprint = getSplitStateFingerprint(
    projectRoot,
    head,
    currentChanges,
    artifact.scope,
  );
  const headMatches = currentHead === artifact.baseHead;
  const changesMatch =
    JSON.stringify(canonicalChanges(currentChanges)) ===
    JSON.stringify(canonicalChanges(artifact.changes));
  const fingerprintMatches = currentFingerprint === artifact.fingerprint;
  if (!headMatches || !changesMatch || !fingerprintMatches) {
    throw fail(
      ERROR_CATEGORIES.CONCURRENT_MODIFICATION,
      'Plan snapshot no longer matches the repository state.',
      {
        code: 'plan_stale',
        nextAction: 'Re-run aicommit inspect --output=json and create a fresh plan.',
        data: {
          ...(target.planId ? { planId: target.planId } : {}),
          valid: false,
          headMatches,
          changesMatch,
          fingerprintMatches,
        },
      },
    );
  }

  if (!machineOutput) {
    console.log(
      '\n  ' +
        chalk.green('✓') +
        chalk.dim(
          ` Plan valid (${artifact.groups.length} group(s), scope: ${artifact.scope}): ${sanitizeTerminalText(
            target.planId || loaded.path,
          )}\n`,
        ),
    );
  }

  return {
    message: artifact.groups.length === 1 ? artifact.groups[0].message : null,
    plan: artifact.groups,
    planFile: loaded.path,
    scope: artifact.scope,
    changeCount: artifact.changes.length,
    warnings: [],
    exitReason: 'plan_valid',
    committed: false,
    data: {
      ...(target.planId ? { planId: target.planId } : {}),
      valid: true,
      headMatches,
      changesMatch,
      fingerprintMatches,
      fingerprint: artifact.fingerprint,
      baseHead: artifact.baseHead,
    },
  };
}
