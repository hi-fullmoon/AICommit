import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { ERROR_CATEGORIES, fail } from './errors.js';
import { readGit } from './git.js';
import { validateSplitPlanArtifact } from './split-plan.js';

const PLAN_ID_RE = /^plan-[0-9a-f]{12}$/;
const MAX_MANAGED_PLANS = 20;
const MANAGED_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAN_BYTES = 64 * 1024 * 1024;

export function isValidPlanId(value) {
  return typeof value === 'string' && PLAN_ID_RE.test(value);
}

export function managedPlansDir(projectRoot) {
  const raw = readGit(['rev-parse', '--git-path', 'aicommit/plans'], projectRoot).trim();
  return isAbsolute(raw) ? raw : resolve(projectRoot, raw);
}

export function managedPlanPath(projectRoot, planId) {
  if (!isValidPlanId(planId)) {
    throw fail(
      ERROR_CATEGORIES.CONFIG,
      `Invalid plan id: "${planId}". Expected format "plan-<12 hex chars>".`,
    );
  }
  return join(managedPlansDir(projectRoot), `${planId}.json`);
}

export function generatePlanId() {
  return `plan-${randomBytes(6).toString('hex')}`;
}

export async function pruneManagedPlans(projectRoot, { now = Date.now() } = {}) {
  const dir = managedPlansDir(projectRoot);
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!PLAN_ID_RE.test(id)) continue;
    const fullPath = join(dir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      if (now - info.mtimeMs > MANAGED_PLAN_TTL_MS) {
        await unlink(fullPath).catch(() => {});
        continue;
      }
      entries.push({ fullPath, mtimeMs: info.mtimeMs });
    } catch {
      // Ignore concurrent deletion.
    }
  }
  if (entries.length <= MAX_MANAGED_PLANS) return;
  entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const extra of entries.slice(MAX_MANAGED_PLANS)) {
    await unlink(extra.fullPath).catch(() => {});
  }
}

export async function allocateManagedPlan(projectRoot) {
  await pruneManagedPlans(projectRoot).catch(() => {});
  const planId = generatePlanId();
  return { planId, path: managedPlanPath(projectRoot, planId) };
}

export function resolvePlanTarget(
  projectRoot,
  { file = null, planId = null, cwd = process.cwd() } = {},
) {
  if (file && planId) {
    throw fail(ERROR_CATEGORIES.CONFIG, 'Specify either --file or --plan, not both.');
  }
  if (planId) {
    return { planId, path: managedPlanPath(projectRoot, planId), managed: true };
  }
  if (file) {
    return { planId: null, path: resolve(cwd, file), managed: false };
  }
  throw fail(
    ERROR_CATEGORIES.CONFIG,
    'A plan target is required: use --plan=<id> or --file=<path>.',
  );
}

export async function replacePlanArtifact(path, artifact) {
  const absolute = resolve(path);
  const validated = validateSplitPlanArtifact(artifact);
  const serialized = JSON.stringify(validated, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > MAX_PLAN_BYTES) {
    throw new Error('Split plan exceeds the 64 MiB limit.');
  }
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  const temporary = `${absolute}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, serialized, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, absolute);
  } catch (err) {
    await unlink(temporary).catch(() => {});
    throw err;
  }
  return absolute;
}

export async function removeManagedPlan(projectRoot, planId) {
  if (!planId || !isValidPlanId(planId)) return;
  await unlink(managedPlanPath(projectRoot, planId)).catch(() => {});
}
