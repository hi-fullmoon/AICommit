import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { userConfig } from '../test-support/config-fixture.js';

const CLI = fileURLToPath(new URL('../bin/aicommit.js', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function runCliSync(cwd, home, args, input = null) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input: input ?? undefined,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    encoding: 'utf8',
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runCliAsync(cwd, home, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

function initRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'plan@example.com']);
  git(repo, ['config', 'user.name', 'Plan Test']);
  writeFileSync(join(repo, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'b.js'), 'export const b = 1;\n');
  git(repo, ['add', 'a.js', 'b.js']);
  git(repo, ['commit', '-qm', 'chore: init']);
  return repo;
}

test('BYO-Plan workflow: plan create -> validate -> update -> apply cleans up managed plan', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-plan-wf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.aicommit'), { recursive: true });
  writeFileSync(
    join(home, '.aicommit', 'config.json'),
    JSON.stringify(userConfig({ language: 'en', reasoning: { mode: 'off' } })),
  );
  const repo = initRepo(root);
  writeFileSync(join(repo, 'a.js'), 'export const a = 2;\n');
  writeFileSync(join(repo, 'b.js'), 'export const b = 2;\n');

  const payload = JSON.stringify({
    groups: [
      { message: 'feat(a): update module a', files: ['a.js'] },
      { message: 'fix(b): update module b', files: ['b.js'] },
    ],
  });
  const created = runCliSync(
    repo,
    home,
    ['plan', 'create', '--scope=all', '--stdin', '--output=json'],
    payload,
  );
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const createdJson = JSON.parse(created.stdout);
  assert.equal(createdJson.exitReason, 'plan_created');
  assert.match(createdJson.data.planId, /^plan-[0-9a-f]{12}$/);
  assert.ok(existsSync(createdJson.planFile));

  const validated = runCliSync(repo, home, [
    'plan',
    'validate',
    `--plan=${createdJson.data.planId}`,
    '--output=json',
  ]);
  assert.equal(validated.code, 0, validated.stdout + validated.stderr);
  assert.equal(JSON.parse(validated.stdout).data.valid, true);

  const updatedGroups = JSON.stringify([
    { message: 'feat(a): refine module a logic', files: ['a.js'] },
    { message: 'fix(b): refine module b logic', files: ['b.js'] },
  ]);
  const updated = runCliSync(repo, home, [
    'plan',
    'update',
    `--plan=${createdJson.data.planId}`,
    `--groups-json=${updatedGroups}`,
    '--output=json',
  ]);
  assert.equal(updated.code, 0, updated.stdout + updated.stderr);
  assert.equal(JSON.parse(updated.stdout).plan[0].message, 'feat(a): refine module a logic');

  const applied = runCliSync(repo, home, [
    'apply',
    `--plan=${createdJson.data.planId}`,
    '--yes',
    '--output=json',
  ]);
  assert.equal(applied.code, 0, applied.stdout + applied.stderr);
  const appliedJson = JSON.parse(applied.stdout);
  assert.equal(appliedJson.committed, true);
  assert.equal(existsSync(createdJson.planFile), false);

  const subjects = git(repo, ['log', '-2', '--pretty=%s']).trim().split('\n');
  assert.deepEqual(subjects, ['fix(b): refine module b logic', 'feat(a): refine module a logic']);
});

test('plan create fails closed on sensitive files and plan validate detects stale fingerprints', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-plan-safety-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.aicommit'), { recursive: true });
  writeFileSync(
    join(home, '.aicommit', 'config.json'),
    JSON.stringify(userConfig({ language: 'en', reasoning: { mode: 'off' } })),
  );
  const repo = initRepo(root);

  writeFileSync(join(repo, '.env'), 'SECRET_TOKEN=abcdefghijklmnop\n');
  const blocked = runCliSync(repo, home, [
    'plan',
    'create',
    '--scope=all',
    '--message=chore: add env',
    '--output=json',
  ]);
  assert.equal(blocked.code, 7, blocked.stdout + blocked.stderr);
  const blockedJson = JSON.parse(blocked.stdout);
  assert.equal(blockedJson.error.category, 'sensitive_data');
  assert.ok(blockedJson.error.nextAction);

  rmSync(join(repo, '.env'));
  writeFileSync(join(repo, 'a.js'), 'export const a = 3;\n');
  git(repo, ['add', 'a.js']);
  const created = runCliSync(repo, home, [
    'plan',
    'create',
    '--scope=staged',
    '--message=feat: update a',
    '--output=json',
  ]);
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const planId = JSON.parse(created.stdout).data.planId;

  // Mutate staged content to invalidate fingerprint.
  writeFileSync(join(repo, 'a.js'), 'export const a = 4;\n');
  git(repo, ['add', 'a.js']);
  const stale = runCliSync(repo, home, ['plan', 'validate', `--plan=${planId}`, '--output=json']);
  assert.equal(stale.code, 8, stale.stdout + stale.stderr);
  assert.equal(JSON.parse(stale.stdout).error.code, 'plan_stale');

  // plan update must refuse overwriting a file inside the working tree.
  const inTreeFile = join(repo, 'in-tree-plan.json');
  writeFileSync(inTreeFile, '{}\n');
  const blockedUpdate = runCliSync(repo, home, [
    'plan',
    'update',
    `--file=${inTreeFile}`,
    '--message=feat: blocked',
    '--output=json',
  ]);
  assert.equal(blockedUpdate.code, 2, blockedUpdate.stdout + blockedUpdate.stderr);
  assert.match(JSON.parse(blockedUpdate.stdout).error.message, /outside the working tree/);
});

test('generate without --file allocates managed planId and passes --hint to the provider', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-gen-managed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.aicommit'), { recursive: true });
  const repo = initRepo(root);
  writeFileSync(join(repo, 'a.js'), 'export const a = 9;\n');
  git(repo, ['add', 'a.js']);

  const bodies = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'fix(a): avoid race condition in init' } }],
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

  const generated = await runCliAsync(repo, home, [
    'generate',
    '--scope=staged',
    '--hint=Fixes init race condition',
    '--yes',
    '--output=json',
  ]);
  assert.equal(generated.code, 0, generated.stdout + generated.stderr);
  const genJson = JSON.parse(generated.stdout);
  assert.match(genJson.data.planId, /^plan-[0-9a-f]{12}$/);
  assert.match(JSON.stringify(bodies[0].messages), /Fixes init race condition/);

  const applied = await runCliAsync(repo, home, [
    'apply',
    `--plan=${genJson.data.planId}`,
    '--yes',
    '--output=json',
  ]);
  assert.equal(applied.code, 0, applied.stdout + applied.stderr);
  assert.equal(
    git(repo, ['log', '-1', '--pretty=%s']).trim(),
    'fix(a): avoid race condition in init',
  );
});
