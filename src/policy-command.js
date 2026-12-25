import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { loadConfig } from './config.js';
import {
  applyCommitlintPolicy,
  DEFAULT_REPOSITORY_CONTEXT,
  detectCommitlintConstraints,
} from './context.js';
import { ERROR_CATEGORIES, fail } from './errors.js';
import { readGit } from './git.js';
import { normalizeCommitPolicy, validateCommitCandidate } from './policy.js';
import { renderTeamPolicyTemplate } from './team-policy.js';

const MAX_MESSAGE_FILE_BYTES = 1024 * 1024;
const MAX_RANGE_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_RANGE_COMMITS = 1000;

function normalizedPolicyDocument(policy) {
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

function policyFingerprint(policy) {
  return createHash('sha256')
    .update(JSON.stringify(normalizedPolicyDocument(policy)))
    .digest('hex');
}

async function messageFromFile(path, cwd = process.cwd()) {
  const absolutePath = resolve(cwd, path);
  let info;
  try {
    info = await lstat(absolutePath);
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Cannot read policy message file: ${path}`, { cause: err });
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Policy message file must be a regular file: ${path}`);
  }
  if (info.size > MAX_MESSAGE_FILE_BYTES) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Policy message file exceeds 1 MiB: ${path}`);
  }
  try {
    return [{ id: 'message-file', message: await readFile(absolutePath, 'utf8') }];
  } catch (err) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Cannot read policy message file: ${path}`, { cause: err });
  }
}

function messagesFromRange(projectRoot, range) {
  if (
    typeof range !== 'string' ||
    !range ||
    range.length > 512 ||
    range.startsWith('-') ||
    /[\0\r\n]/.test(range)
  ) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Policy Git range is invalid.');
  }
  const output = readGit(
    ['log', '-z', '--format=%H%x00%B', range, '--'],
    projectRoot,
    MAX_RANGE_OUTPUT_BYTES,
  );
  const fields = output.split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length % 2 !== 0) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, 'Git returned a malformed commit-message stream.');
  }
  const messages = [];
  for (let index = 0; index < fields.length; index += 2) {
    messages.push({ id: fields[index], message: fields[index + 1] });
  }
  if (!messages.length) {
    throw fail(ERROR_CATEGORIES.GIT_STATE, `Git range contains no commits: ${range}`);
  }
  if (messages.length > MAX_RANGE_COMMITS) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `Policy check is limited to ${MAX_RANGE_COMMITS} commits per run.`,
    );
  }
  return messages;
}

function resultFor(entry, policy) {
  // Team checks treat the resolved repository language as an explicit rule,
  // even when the document says "inherit" inside commitPolicy.
  const validation = validateCommitCandidate(entry.message, {
    policy: { ...policy, language: policy.effectiveLanguage },
  });
  return {
    id: entry.id,
    valid: validation.valid,
    issues: validation.issues.map(({ code, message, severity }) => ({ code, message, severity })),
  };
}

function printResults(data) {
  console.log(`Policy: commitPolicy v${data.policy.version} (${data.policyFingerprint})`);
  for (const result of data.results) {
    console.log(`${result.valid ? '✓' : '✗'} ${result.id}`);
    for (const issue of result.issues) {
      console.log(`  ${issue.severity}: ${issue.code}: ${issue.message}`);
    }
  }
  console.log(
    data.valid
      ? `Policy valid for ${data.results.length} commit message(s).`
      : `Policy violations found in ${data.invalidCount} commit message(s).`,
  );
}

function policyIssueHint(code, policy) {
  switch (code) {
    case 'format':
      return 'Use "<type>[optional scope][optional !]: <subject>" on the first line.';
    case 'type':
      return `Use an allowed type: ${policy.types.join(', ')}.`;
    case 'scope_required':
      return policy.scope.values.length
        ? `Include a required scope (${policy.scope.values.join(', ')}).`
        : 'Include a required scope.';
    case 'scope_forbidden':
      return 'Remove the scope from the commit header.';
    case 'scope_value':
      return policy.scope.values.length
        ? `Use an allowed scope: ${policy.scope.values.join(', ')}.`
        : 'Use a scope that is not disallowed by policy.';
    case 'subject_length':
      return `Keep the subject at most ${policy.subject.maxLength} characters.`;
    case 'header_length':
      return `Keep the complete header at most ${policy.subject.headerMaxLength} characters.`;
    case 'language':
      return `Write the subject in ${policy.effectiveLanguage === 'zh' ? 'Simplified Chinese' : 'English'}.`;
    case 'body_separator':
      return 'Separate the body from the subject with a blank line.';
    case 'body_required':
      return 'Add a non-empty commit body.';
    case 'body_forbidden':
      return 'Remove the commit body.';
    case 'body_length':
      return `Keep the body at most ${policy.body.maxLines} non-empty lines.`;
    case 'breaking_forbidden':
      return 'Remove breaking-change markers.';
    case 'breaking_required':
      return 'Add a "!" marker or "BREAKING CHANGE:" footer.';
    default:
      return null;
  }
}

async function readStdinMessage() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_MESSAGE_FILE_BYTES) {
      throw fail(ERROR_CATEGORIES.CONFIG, 'Policy stdin message exceeds 1 MiB.');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Policy stdin message is empty.');
  }
  return [{ id: 'stdin', message: text }];
}

function messageFromInline(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Policy message must be a non-empty string.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_FILE_BYTES) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Policy message exceeds 1 MiB.');
  }
  return [{ id: 'message', message: text }];
}

export async function runPolicyCommand(
  action,
  {
    messageFile = null,
    message = null,
    stdin = false,
    range = null,
    machineOutput = false,
    cwd = process.cwd(),
  } = {},
) {
  if (action === 'template') {
    process.stdout.write(renderTeamPolicyTemplate());
    return { exitReason: 'policy_template' };
  }

  const loaded = await loadConfig(null, { resolveCredentials: false, cwd });
  const constraints = detectCommitlintConstraints(
    loaded.projectRoot,
    DEFAULT_REPOSITORY_CONTEXT.commitlint,
  );
  const effective = applyCommitlintPolicy(
    loaded.config.commitPolicy,
    constraints,
    loaded.config.language,
  );
  const policy = normalizeCommitPolicy(effective, loaded.config.language);
  const entries = messageFile
    ? await messageFromFile(messageFile, cwd)
    : message !== null
      ? messageFromInline(message)
      : stdin
        ? await readStdinMessage()
        : messagesFromRange(loaded.projectRoot, range || 'HEAD');
  const source = messageFile
    ? 'file'
    : message !== null
      ? 'message'
      : stdin
        ? 'stdin'
        : 'git-range';
  const results = entries.map((entry) => resultFor(entry, policy));
  const invalidCount = results.filter((result) => !result.valid).length;
  const machineResults = results.map((result) => ({
    id: result.id,
    valid: result.valid,
    issues: result.issues.map(({ code, severity }) => {
      const hint = policyIssueHint(code, policy);
      return hint ? { code, severity, hint } : { code, severity };
    }),
  }));
  const data = {
    valid: invalidCount === 0,
    invalidCount,
    policy: normalizedPolicyDocument(policy),
    policyFingerprint: policyFingerprint(policy),
    source,
    range: source === 'git-range' ? range || 'HEAD' : null,
    commitlintSource: constraints?.path || null,
    results: machineResults,
  };
  if (!machineOutput) printResults({ ...data, results });
  if (invalidCount) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Team policy rejected ${invalidCount} commit message(s).`, {
      code: 'policy_violation',
      nextAction: 'Adjust the commit message to satisfy data.policy rules and re-check.',
      reported: !machineOutput,
      data,
    });
  }
  return { exitReason: 'policy_valid', data };
}
