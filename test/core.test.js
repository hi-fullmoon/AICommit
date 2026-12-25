import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyPlan,
  checkPolicy,
  createPlan,
  diagnose,
  generateCommitPlan,
  getSplitStatus,
  inspectRepo,
  updatePlan,
  validatePlan,
} from '../src/core.js';
import { renderTeamPolicyTemplate, TEAM_POLICY_FILENAME } from '../src/team-policy.js';
import { userConfig } from '../test-support/config-fixture.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'core@example.com']);
  git(dir, ['config', 'user.name', 'Core Test']);
  writeFileSync(join(dir, 'index.js'), 'export const v = 1;\n');
  writeFileSync(join(dir, TEAM_POLICY_FILENAME), renderTeamPolicyTemplate());
  git(dir, ['add', 'index.js', TEAM_POLICY_FILENAME]);
  git(dir, ['commit', '-qm', 'chore: init']);
  return dir;
}

test('headless core runs against explicit cwd without mutating process.cwd()', async (t) => {
  const originalCwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'aicommit-core-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoA = makeRepo(join(root, 'repo-a'));
  const repoB = makeRepo(join(root, 'repo-b'));
  writeFileSync(join(repoA, 'index.js'), 'export const v = 2;\n');
  git(repoA, ['add', 'index.js']);
  writeFileSync(join(repoB, 'index.js'), 'export const v = 3;\n');

  const [inspA, inspB] = await Promise.all([
    inspectRepo({ cwd: repoA }),
    inspectRepo({ cwd: repoB }),
  ]);
  assert.equal(process.cwd(), originalCwd);
  assert.equal(inspA.data.inspect.changes.counts.staged, 1);
  assert.equal(inspB.data.inspect.changes.counts.staged, 0);
  assert.equal(inspB.data.inspect.changes.counts.unstaged, 1);

  const diag = await diagnose({ cwd: repoA, offline: true });
  assert.equal(diag.exitReason, 'doctor_ok');
  assert.ok(diag.data.checks.some((c) => c.name === 'Connectivity' && c.status === 'skip'));

  const policyOk = await checkPolicy({ cwd: repoA, message: 'feat(core): add headless api' });
  assert.equal(policyOk.data.valid, true);

  const created = await createPlan({
    cwd: repoA,
    scope: 'staged',
    message: 'feat(core): initial draft',
  });
  assert.match(created.data.planId, /^plan-[0-9a-f]{12}$/);

  const valid = await validatePlan({ cwd: repoA, planId: created.data.planId });
  assert.equal(valid.data.valid, true);

  const updated = await updatePlan({
    cwd: repoA,
    planId: created.data.planId,
    message: 'feat(core): finalized headless commit',
  });
  assert.equal(updated.plan[0].message, 'feat(core): finalized headless commit');

  const applied = await applyPlan({ cwd: repoA, planId: created.data.planId });
  assert.equal(applied.committed, true);
  assert.equal(
    git(repoA, ['log', '-1', '--pretty=%s']).trim(),
    'feat(core): finalized headless commit',
  );

  const splitStat = await getSplitStatus({ cwd: repoA });
  assert.equal(splitStat.data.split.state, 'idle');
  assert.equal(process.cwd(), originalCwd);

  // Concurrent muted calls must restore console.log cleanly.
  const consoleBefore = console.log;
  await Promise.all([
    diagnose({ cwd: repoA, offline: true }),
    diagnose({ cwd: repoB, offline: true }),
  ]);
  assert.equal(console.log, consoleBefore);

  // Relative file path must resolve against cwd, not process.cwd().
  writeFileSync(join(repoB, 'index.js'), 'export const v = 4;\n');
  git(repoB, ['add', 'index.js']);
  const relPlan = await createPlan({
    cwd: repoB,
    scope: 'staged',
    message: 'feat(core): resolve relative plan file against cwd',
    file: '../relative-plan.json',
  });
  assert.equal(relPlan.planFile, join(root, 'relative-plan.json'));
  const relValid = await validatePlan({ cwd: repoB, file: '../relative-plan.json' });
  assert.equal(relValid.data.valid, true);

  // Non-string cwd must classify as config error.
  await assert.rejects(
    () => inspectRepo({ cwd: 123 }),
    (err) => err.category === 'config',
  );
});

test('headless core generateCommitPlan works with local stub provider and explicit cwd', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-core-gen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const home = join(root, 'home');
  mkdirSync(join(home, '.aicommit'), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  });

  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'fix(core): preserve cwd in headless generate' } }],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  writeFileSync(
    join(home, '.aicommit', 'config.json'),
    JSON.stringify(
      userConfig({
        apiUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
        apiKey: '',
        language: 'en',
        reasoning: { mode: 'off' },
      }),
    ),
  );

  const repo = makeRepo(join(root, 'repo'));
  writeFileSync(join(repo, 'index.js'), 'export const v = 42;\n');
  git(repo, ['add', 'index.js']);

  const generated = await generateCommitPlan({
    cwd: repo,
    scope: 'staged',
    hint: 'Keep process cwd untouched',
  });
  assert.equal(generated.message, 'fix(core): preserve cwd in headless generate');
  assert.match(generated.data.planId, /^plan-[0-9a-f]{12}$/);
});
