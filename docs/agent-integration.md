# AI Agent & MCP Integration

`aicommit` provides three first-class interfaces for AI coding agents and automation tools while preserving every safety guardrail (untrusted project config filtering, sensitive-data fail-closed protection, SHA-256 snapshot fingerprinting, and transactional split checkpoints):

1. **Machine CLI (`--output=json`)** — strict one-object JSON output on stdout, diagnostics on stderr, stable exit codes, managed `planId` storage, and explicit `--cwd`.
2. **Stdio MCP Server (`aicommit mcp`)** — zero-dependency JSON-RPC 2.0 MCP server exposing 8 typed tools.
3. **Headless Core (`@hifullmoon/aicommit/core`)** — programmatic ESM API with explicit `cwd` and no `process.chdir()` side effects.

---

## Recommended Agent Loop

```text
inspect -> plan (create or generate) -> review / update -> apply -> recover (if interrupted)
```

### 1. Inspect Repository State (Zero LLM Calls)

```bash
aicommit inspect --cwd=/path/to/repo --output=json
```

Returns changed files (`staged`, `unstaged`, `untracked`), diff stats, effective `commitPolicy` (including team policy and commitlint rules), sensitive-data findings, pending split checkpoint state, and large-change assessment.

### 2A. BYO-Message / BYO-Plan (No Extra LLM Round-Trip)

When the coding agent already knows the commit intent and logical grouping, pass the message or groups directly to `aicommit plan create`. `aicommit` enforces `commitPolicy`, runs sensitive-data checks (fail-closed), fingerprints the repository, and allocates a managed `planId` under `.git/aicommit/plans/`:

```bash
# Single commit
aicommit plan create --scope=staged --message="feat(cli): add inspect command" --output=json

# Multi-commit logical split via stdin JSON
printf '%s' '{"groups":[{"message":"feat(core): add headless api","files":["src/core.js"]},{"message":"test(core): cover headless api","files":["test/core.test.js"]}]}' \
  | aicommit plan create --scope=all --stdin --output=json
```

### 2B. Generate with AICommit's Configured Model

Omit `--file` to allocate a managed `planId`, and optionally pass `--hint` (max 500 chars) to supply domain context without overriding `commitPolicy`:

```bash
aicommit generate --scope=staged --hint="Fixes concurrent index race in apply flow" --yes --output=json
aicommit split plan --scope=all --hint="Separate runtime changes from tests" --yes --output=json
```

### 3. Validate or Refine a Plan

```bash
aicommit plan validate --plan=plan-a1b2c3d4e5f6 --output=json
aicommit plan update --plan=plan-a1b2c3d4e5f6 --message="fix(cli): clarify error nextAction" --output=json
```

### 4. Apply the Verified Plan

```bash
aicommit apply --plan=plan-a1b2c3d4e5f6 --yes --output=json
```

`apply` re-verifies `baseHead`, the change set, and the SHA-256 fingerprint before creating commits, and cleans up the managed plan file on success.

### 5. Recover Interrupted Split Transactions

```bash
aicommit split status --output=json
aicommit split resume --yes --output=json
aicommit split abort --yes --output=json
```

---

## MCP Server Setup (`aicommit mcp`)

Configure your MCP client (Claude Code, Cursor, Antigravity, Codex, etc.) to launch `aicommit mcp` over stdio:

```json
{
  "mcpServers": {
    "aicommit": {
      "command": "aicommit",
      "args": ["mcp"]
    }
  }
}
```

### Exposed MCP Tools

| Tool                     | Side Effects                                                    | Purpose                                                                             |
| ------------------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `aicommit_inspect`       | Read-only                                                       | Inspect changes, effective policy, sensitivity, and split status                    |
| `aicommit_doctor`        | Read-only (`offline: true` default)                             | Verify Node, Git, config, endpoint security, credentials, and optional connectivity |
| `aicommit_policy_check`  | Read-only                                                       | Validate candidate message, file, or Git range against team policy                  |
| `aicommit_plan_create`   | Writes managed/exported plan                                    | Create a validated plan from agent-authored message or groups (zero LLM call)       |
| `aicommit_plan_generate` | Calls configured provider + writes plan                         | Generate a single or split plan with optional `hint`                                |
| `aicommit_plan_update`   | Updates existing plan                                           | Revise commit messages or groups and re-verify policy/fingerprint                   |
| `aicommit_plan_apply`    | Creates Git commits (`validateOnly` for dry check)              | Apply a fingerprinted plan transactionally                                          |
| `aicommit_split_recover` | `status` read-only; `resume` commits; `abort` clears checkpoint | Recover or clear interrupted split transactions                                     |

---

## Headless Core API (`@hifullmoon/aicommit/core`)

```js
import {
  inspectRepo,
  createPlan,
  applyPlan,
  checkPolicy,
  diagnose,
} from '@hifullmoon/aicommit/core';

const status = await inspectRepo({ cwd: '/path/to/repo' });
const plan = await createPlan({
  cwd: '/path/to/repo',
  scope: 'staged',
  message: 'feat: wire headless commit workflow',
});
const applied = await applyPlan({
  cwd: '/path/to/repo',
  planId: plan.data.planId,
});
```
