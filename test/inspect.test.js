import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderTeamPolicyTemplate, TEAM_POLICY_FILENAME } from '../src/team-policy.js';

const CLI = fileURLToPath(new URL('../bin/aicommit.js', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function runCli(cwd, home, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    encoding: 'utf8',
  });
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

test('aicommit inspect reports repo changes, effective policy, sensitivity, and supports --cwd', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-inspect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const outside = join(root, 'outside');
  const repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(outside);
  mkdirSync(repo);

  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'inspect@example.com']);
  git(repo, ['config', 'user.name', 'Inspect Test']);
  writeFileSync(join(repo, 'app.js'), 'export const a = 1;\n');
  git(repo, ['add', 'app.js']);
  git(repo, ['commit', '-qm', 'init']);

  writeFileSync(join(repo, TEAM_POLICY_FILENAME), renderTeamPolicyTemplate());
  writeFileSync(join(repo, 'app.js'), 'export const a = 2;\n');
  git(repo, ['add', 'app.js']);
  writeFileSync(join(repo, 'notes.md'), 'draft\n');
  writeFileSync(join(repo, '.env'), ['API_KEY', 'fixture-secret-value-12345'].join('=') + '\n');

  const res = runCli(outside, home, ['inspect', `--cwd=${repo}`, '--output=json']);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const output = JSON.parse(res.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.exitReason, 'inspect_ok');
  assert.equal(output.committed, false);

  const inspect = output.data.inspect;
  assert.equal(inspect.repo.unborn, false);
  assert.equal(inspect.changes.counts.staged, 1);
  assert.ok(inspect.changes.counts.untracked >= 2);
  assert.equal(inspect.policy.effectiveLanguage, 'en');
  assert.equal(inspect.sensitive.detected, true);
  assert.ok(inspect.sensitive.findings.some((item) => item.includes('.env')));
  assert.doesNotMatch(res.stdout, /fixture-secret-value-12345/);
  assert.equal(inspect.split.state, 'idle');

  const stagedOnly = runCli(outside, home, [
    'inspect',
    `--cwd=${repo}`,
    '--scope=staged',
    '--output=json',
  ]);
  assert.equal(stagedOnly.code, 0, stagedOnly.stdout + stagedOnly.stderr);
  const stagedOutput = JSON.parse(stagedOnly.stdout);
  assert.equal(stagedOutput.scope, 'staged');
  assert.equal(stagedOutput.data.inspect.sensitive.detected, false);
});

test('aicommit doctor --offline skips connectivity check and returns data.checks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-doctor-offline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  git(repo, ['init', '-q']);

  const res = runCli(root, home, ['doctor', '--offline', `--cwd=${repo}`, '--output=json']);
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const output = JSON.parse(res.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.exitReason, 'doctor_ok');
  assert.ok(Array.isArray(output.data.checks));
  assert.ok(output.data.checks.some((c) => c.name === 'Connectivity' && c.status === 'skip'));
});
