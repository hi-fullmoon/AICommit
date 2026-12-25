import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

import {
  abortSplitTransaction,
  applyPlan,
  checkPolicy,
  createPlan,
  diagnose,
  generateCommitPlan,
  generateSplitPlanArtifact,
  getSplitStatus,
  inspectRepo,
  resumeSplitTransaction,
  updatePlan,
  validatePlan,
} from './core.js';
import { ERROR_CATEGORIES, fail } from './errors.js';
import { errorOutput, successOutput } from './output.js';

const _require = createRequire(import.meta.url);
const { version: VERSION } = _require('../package.json');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

export const MCP_TOOLS = Object.freeze([
  {
    name: 'aicommit_inspect',
    description:
      'Read-only repository inspection (no LLM call, no Git mutation). Returns changed files, diff stats, effective commitPolicy, sensitive-data warnings, split checkpoint status, and large-change assessment.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target repository directory (default: process cwd).' },
        scope: {
          type: 'string',
          enum: ['staged', 'all'],
          description: 'Scope for sensitivity and large-change assessment (default: all).',
        },
      },
    },
  },
  {
    name: 'aicommit_doctor',
    description:
      'Diagnose runtime, configuration, endpoint security, provider capabilities, credentials, and optionally connectivity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        provider: { type: 'string', description: 'Named provider from user config.' },
        model: { type: 'string', description: 'Named model under the selected provider.' },
        offline: {
          type: 'boolean',
          description: 'Skip remote connectivity ping (default: true in agent diagnostics).',
        },
      },
    },
  },
  {
    name: 'aicommit_policy_check',
    description:
      'Validate a candidate commit message, message file, or Git commit range against the effective repository commitPolicy and commitlint rules.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        message: { type: 'string', description: 'Candidate commit message text to validate.' },
        messageFile: { type: 'string', description: 'Path to a commit message file.' },
        range: { type: 'string', description: 'Git revision or range (e.g. origin/main..HEAD).' },
      },
    },
  },
  {
    name: 'aicommit_plan_create',
    description:
      'Create a fingerprinted, policy-validated commit plan directly from caller-authored message or commit groups without calling an external LLM. Sensitive files/secrets fail closed.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        scope: { type: 'string', enum: ['staged', 'all'], description: 'Change scope to lock.' },
        message: {
          type: 'string',
          description: 'Single commit message covering all changes in scope.',
        },
        groups: {
          type: 'array',
          description: 'Multiple logical commit groups partitioning all changes in scope.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['message', 'files'],
            properties: {
              message: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        file: {
          type: 'string',
          description: 'Optional external path for the plan JSON; omit to use a managed planId.',
        },
      },
    },
  },
  {
    name: 'aicommit_plan_generate',
    description:
      'Use the configured AICommit model to generate a validated, fingerprinted single-commit or multi-commit split plan without creating commits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        mode: {
          type: 'string',
          enum: ['single', 'split'],
          description:
            'Generate a single commit plan or a multi-commit split plan (default: single).',
        },
        scope: { type: 'string', enum: ['staged', 'all'], description: 'Change scope to include.' },
        provider: { type: 'string', description: 'Named provider override.' },
        model: { type: 'string', description: 'Named model override.' },
        lang: {
          type: 'string',
          enum: ['zh', 'en'],
          description: 'Language override (if allowed).',
        },
        reasoning: {
          type: 'string',
          enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Reasoning effort override.',
        },
        hint: {
          type: 'string',
          description: 'Short intent hint (max 500 chars); cannot override commitPolicy.',
        },
        file: {
          type: 'string',
          description: 'Optional plan output path; omit to allocate a managed planId.',
        },
      },
    },
  },
  {
    name: 'aicommit_plan_update',
    description:
      'Update commit messages or group assignments in an existing plan, re-validating policy and repository snapshot fingerprint.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        planId: { type: 'string', description: 'Managed planId returned by plan create/generate.' },
        file: { type: 'string', description: 'Path to an exported plan JSON file.' },
        message: { type: 'string', description: 'Replacement single commit message.' },
        groups: {
          type: 'array',
          description: 'Replacement commit groups.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['message', 'files'],
            properties: {
              message: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  {
    name: 'aicommit_plan_apply',
    description:
      'Apply a validated commit plan (by planId or file), verifying base HEAD, change set, and SHA-256 fingerprint before committing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        planId: { type: 'string', description: 'Managed planId to apply.' },
        file: { type: 'string', description: 'Path to an exported plan JSON file.' },
        validateOnly: {
          type: 'boolean',
          description: 'If true, only validate the plan without creating commits.',
        },
      },
    },
  },
  {
    name: 'aicommit_split_recover',
    description:
      'Inspect, resume, or abort an interrupted split commit transaction without rewriting Git history.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        cwd: { type: 'string', description: 'Target repository directory.' },
        action: {
          type: 'string',
          enum: ['status', 'resume', 'abort'],
          description: 'Recovery action to perform.',
        },
      },
    },
  },
]);

function expectObject(value, label = 'arguments') {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw fail(ERROR_CATEGORIES.CONFIG, `Tool ${label} must be a JSON object.`);
  }
  return value;
}

export async function callMcpTool(name, rawArgs = {}) {
  const args = expectObject(rawArgs);
  try {
    let result;
    switch (name) {
      case 'aicommit_inspect':
        result = await inspectRepo({ cwd: args.cwd, scope: args.scope ?? null });
        break;
      case 'aicommit_doctor':
        result = await diagnose({
          cwd: args.cwd,
          provider: args.provider ?? null,
          model: args.model ?? null,
          offline: args.offline !== undefined ? Boolean(args.offline) : true,
        });
        break;
      case 'aicommit_policy_check':
        result = await checkPolicy({
          cwd: args.cwd,
          message: args.message ?? null,
          messageFile: args.messageFile ?? null,
          range: args.range ?? null,
        });
        break;
      case 'aicommit_plan_create':
        if (typeof args.scope !== 'string' || !args.scope) {
          throw fail(
            ERROR_CATEGORIES.CONFIG,
            'aicommit_plan_create requires "scope" ("staged" or "all").',
          );
        }
        result = await createPlan({
          cwd: args.cwd,
          scope: args.scope,
          message: args.message ?? null,
          groups: args.groups ?? null,
          file: args.file ?? null,
        });
        break;
      case 'aicommit_plan_generate': {
        if (typeof args.scope !== 'string' || !args.scope) {
          throw fail(
            ERROR_CATEGORIES.CONFIG,
            'aicommit_plan_generate requires "scope" ("staged" or "all").',
          );
        }
        const mode = args.mode || 'single';
        if (!['single', 'split'].includes(mode)) {
          throw fail(
            ERROR_CATEGORIES.CONFIG,
            `Invalid generate mode: "${mode}". Use single or split.`,
          );
        }
        result =
          mode === 'split'
            ? await generateSplitPlanArtifact({
                cwd: args.cwd,
                scope: args.scope,
                provider: args.provider ?? null,
                model: args.model ?? null,
                lang: args.lang ?? null,
                reasoning: args.reasoning ?? null,
                hint: args.hint ?? null,
                file: args.file ?? null,
              })
            : await generateCommitPlan({
                cwd: args.cwd,
                scope: args.scope,
                provider: args.provider ?? null,
                model: args.model ?? null,
                lang: args.lang ?? null,
                reasoning: args.reasoning ?? null,
                hint: args.hint ?? null,
                file: args.file ?? null,
              });
        break;
      }
      case 'aicommit_plan_update':
        result = await updatePlan({
          cwd: args.cwd,
          planId: args.planId ?? null,
          file: args.file ?? null,
          message: args.message ?? null,
          groups: args.groups ?? null,
        });
        break;
      case 'aicommit_plan_apply':
        result = args.validateOnly
          ? await validatePlan({
              cwd: args.cwd,
              planId: args.planId ?? null,
              file: args.file ?? null,
            })
          : await applyPlan({
              cwd: args.cwd,
              planId: args.planId ?? null,
              file: args.file ?? null,
            });
        break;
      case 'aicommit_split_recover':
        if (args.action === 'status') result = await getSplitStatus({ cwd: args.cwd });
        else if (args.action === 'resume') result = await resumeSplitTransaction({ cwd: args.cwd });
        else if (args.action === 'abort') result = await abortSplitTransaction({ cwd: args.cwd });
        else {
          throw fail(
            ERROR_CATEGORIES.CONFIG,
            `Invalid split recover action: "${args.action}". Use status, resume, or abort.`,
          );
        }
        break;
      default:
        throw fail(ERROR_CATEGORIES.CONFIG, `Unknown MCP tool: ${name}`);
    }

    const payload = successOutput(result);
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: false,
    };
  } catch (err) {
    const payload = errorOutput(err);
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: true,
    };
  }
}

function jsonRpcError(id, code, message) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  };
}

export async function handleMcpMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  const isNotification = id === undefined;

  if (typeof method !== 'string') {
    return isNotification ? null : jsonRpcError(id, -32600, 'Invalid Request: missing method');
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'aicommit',
          version: VERSION,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    if (typeof toolName !== 'string' || !toolName) {
      return isNotification ? null : jsonRpcError(id, -32602, 'Invalid params: missing tool name');
    }
    const result = await callMcpTool(toolName, params?.arguments);
    return isNotification ? null : { jsonrpc: '2.0', id, result };
  }

  return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export async function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const writeFrame = (frame) => {
    if (!frame) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFrame(jsonRpcError(null, -32700, 'Parse error'));
      continue;
    }
    try {
      const response = await handleMcpMessage(parsed);
      writeFrame(response);
    } catch (err) {
      writeFrame(jsonRpcError(parsed?.id ?? null, -32603, err?.message || 'Internal error'));
    }
  }
}
