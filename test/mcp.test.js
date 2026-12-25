import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderTeamPolicyTemplate, TEAM_POLICY_FILENAME } from '../src/team-policy.js';
import { userConfig } from '../test-support/config-fixture.js';

const CLI = fileURLToPath(new URL('../bin/aicommit.js', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function createMcpClient(home) {
  const child = spawn(process.execPath, [CLI, 'mcp'], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      const waiter = pending.get(frame.id);
      if (waiter) {
        pending.delete(frame.id);
        waiter.resolve(frame);
      }
    }
  });
  let nextId = 1;
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => child.on('close', resolve));
      return { stderr };
    },
  };
}

test('aicommit mcp serves stdio JSON-RPC 2.0 handshake, tool discovery, and full commit lifecycle', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repo);

  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'mcp@example.com']);
  git(repo, ['config', 'user.name', 'MCP Test']);
  writeFileSync(join(repo, 'app.js'), 'export const x = 1;\n');
  writeFileSync(join(repo, TEAM_POLICY_FILENAME), renderTeamPolicyTemplate());
  git(repo, ['add', 'app.js', TEAM_POLICY_FILENAME]);
  git(repo, ['commit', '-qm', 'chore: init']);
  writeFileSync(join(repo, 'app.js'), 'export const x = 2;\n');
  git(repo, ['add', 'app.js']);

  const client = createMcpClient(home);
  t.after(() => client.close());

  const init = await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.equal(init.result.serverInfo.name, 'aicommit');
  assert.equal(init.result.protocolVersion, '2025-03-26');
  client.notify('notifications/initialized', {});

  const ping = await client.request('ping');
  assert.deepEqual(ping.result, {});

  const list = await client.request('tools/list');
  const toolNames = list.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
    'aicommit_inspect',
    'aicommit_doctor',
    'aicommit_policy_check',
    'aicommit_plan_create',
    'aicommit_plan_generate',
    'aicommit_plan_update',
    'aicommit_plan_apply',
    'aicommit_split_recover',
  ]);

  const inspected = await client.request('tools/call', {
    name: 'aicommit_inspect',
    arguments: { cwd: repo },
  });
  assert.equal(inspected.result.isError, false);
  assert.equal(inspected.result.structuredContent.data.inspect.changes.counts.staged, 1);

  const doctor = await client.request('tools/call', {
    name: 'aicommit_doctor',
    arguments: { cwd: repo },
  });
  assert.equal(doctor.result.isError, false);
  assert.ok(doctor.result.structuredContent.data.checks.length >= 6);

  const policyInvalid = await client.request('tools/call', {
    name: 'aicommit_policy_check',
    arguments: { cwd: repo, message: 'bad commit message' },
  });
  assert.equal(policyInvalid.result.isError, true);
  assert.equal(policyInvalid.result.structuredContent.error.code, 'policy_violation');

  const created = await client.request('tools/call', {
    name: 'aicommit_plan_create',
    arguments: {
      cwd: repo,
      scope: 'staged',
      message: 'feat(mcp): initial commit draft',
    },
  });
  assert.equal(created.result.isError, false);
  const planId = created.result.structuredContent.data.planId;
  assert.match(planId, /^plan-[0-9a-f]{12}$/);

  const updated = await client.request('tools/call', {
    name: 'aicommit_plan_update',
    arguments: {
      cwd: repo,
      planId,
      message: 'feat(mcp): apply commit via stdio tool',
    },
  });
  assert.equal(updated.result.isError, false);

  const dryCheck = await client.request('tools/call', {
    name: 'aicommit_plan_apply',
    arguments: { cwd: repo, planId, validateOnly: true },
  });
  assert.equal(dryCheck.result.isError, false);
  assert.equal(dryCheck.result.structuredContent.data.valid, true);

  const applied = await client.request('tools/call', {
    name: 'aicommit_plan_apply',
    arguments: { cwd: repo, planId },
  });
  assert.equal(applied.result.isError, false);
  assert.equal(applied.result.structuredContent.committed, true);
  assert.equal(
    git(repo, ['log', '-1', '--pretty=%s']).trim(),
    'feat(mcp): apply commit via stdio tool',
  );

  const status = await client.request('tools/call', {
    name: 'aicommit_split_recover',
    arguments: { cwd: repo, action: 'status' },
  });
  assert.equal(status.result.isError, false);
  assert.equal(status.result.structuredContent.data.split.state, 'idle');

  const missingScope = await client.request('tools/call', {
    name: 'aicommit_plan_create',
    arguments: { cwd: repo, message: 'feat: missing scope' },
  });
  assert.equal(missingScope.result.isError, true);
  assert.equal(missingScope.result.structuredContent.error.category, 'config');

  const unknown = await client.request('tools/call', {
    name: 'aicommit_nonexistent',
    arguments: {},
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.result.structuredContent.error.category, 'config');
});

test('aicommit mcp aicommit_plan_generate supports single and split modes without corrupting stdio', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aicommit-mcp-gen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(join(home, '.aicommit'), { recursive: true });
  mkdirSync(repo);

  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'mcp@example.com']);
  git(repo, ['config', 'user.name', 'MCP Test']);
  writeFileSync(join(repo, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'b.js'), 'export const b = 1;\n');
  git(repo, ['add', 'a.js', 'b.js']);
  git(repo, ['commit', '-qm', 'chore: init']);
  writeFileSync(join(repo, 'a.js'), 'export const a = 2;\n');
  writeFileSync(join(repo, 'b.js'), 'export const b = 2;\n');
  git(repo, ['add', 'a.js', 'b.js']);

  let callCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      callCount++;
      const content =
        callCount === 1
          ? 'feat(mcp): generate single plan via mcp'
          : JSON.stringify([
              { subject: 'feat(a): update a via mcp split', files: ['a.js'] },
              { subject: 'fix(b): update b via mcp split', files: ['b.js'] },
            ]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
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

  const client = createMcpClient(home);
  t.after(() => client.close());
  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });

  const single = await client.request('tools/call', {
    name: 'aicommit_plan_generate',
    arguments: { cwd: repo, mode: 'single', scope: 'staged', hint: 'Single test' },
  });
  assert.equal(single.result.isError, false);
  assert.equal(single.result.structuredContent.message, 'feat(mcp): generate single plan via mcp');
  assert.match(single.result.structuredContent.data.planId, /^plan-[0-9a-f]{12}$/);

  const split = await client.request('tools/call', {
    name: 'aicommit_plan_generate',
    arguments: { cwd: repo, mode: 'split', scope: 'staged', hint: 'Split test' },
  });
  assert.equal(split.result.isError, false);
  assert.equal(split.result.structuredContent.plan.length, 2);
  const splitPlanId = split.result.structuredContent.data.planId;
  assert.match(splitPlanId, /^plan-[0-9a-f]{12}$/);

  const applied = await client.request('tools/call', {
    name: 'aicommit_plan_apply',
    arguments: { cwd: repo, planId: splitPlanId },
  });
  assert.equal(applied.result.isError, false);
  assert.equal(applied.result.structuredContent.committed, true);
  const subjects = git(repo, ['log', '-2', '--pretty=%s']).trim().split('\n');
  assert.deepEqual(subjects, ['fix(b): update b via mcp split', 'feat(a): update a via mcp split']);
});
