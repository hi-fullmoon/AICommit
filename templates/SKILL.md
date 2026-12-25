---
name: aicommit-agent
description: Safely inspect repository state, validate commit messages against team policy, and create single or multi-commit transactional commits using aicommit CLI or MCP tools.
---

# Using `aicommit` as an AI Coding Agent

Always prefer the two-phase `inspect -> plan -> apply` workflow over raw `git commit` when working in repositories with `aicommit` policies or multi-commit changes.

## Standard Workflow

1. **Inspect first (zero LLM cost, read-only)**:
   - CLI: `aicommit inspect --cwd=<repo> --output=json`
   - MCP: `aicommit_inspect({ cwd })`
   - Check `data.inspect.split.state`. If `"pending"`, inspect/recover with `split status` before creating new commits.
   - Check `data.inspect.sensitive.detected`. If `true`, stop and ask the user to remove or unstage sensitive files/secrets.
   - Read `data.inspect.policy` to learn allowed `types`, `scope`, `subject.maxLength`, `body`, and `effectiveLanguage`.

2. **Create or Generate a Plan**:
   - **Preferred when you authored the changes (BYO-Plan, zero extra LLM call)**:
     - Single commit: `aicommit plan create --cwd=<repo> --scope=staged --message="<msg>" --output=json`
     - Split commits: pipe `{"groups":[{"message":"...","files":["..."]}]}` into `aicommit plan create --cwd=<repo> --scope=all --stdin --output=json`
     - MCP: `aicommit_plan_create({ cwd, scope, message | groups })`
   - **When delegating drafting to AICommit's configured provider**:
     - Single: `aicommit generate --cwd=<repo> --scope=staged --hint="<intent>" --yes --output=json`
     - Split: `aicommit split plan --cwd=<repo> --scope=all --hint="<intent>" --yes --output=json`
     - MCP: `aicommit_plan_generate({ cwd, mode: "single" | "split", scope, hint })`

3. **Review and Refine (if needed)**:
   - Validate draft message alone: `aicommit policy check --cwd=<repo> --message="<msg>" --output=json`
   - Update existing plan: `aicommit plan update --cwd=<repo> --plan=<planId> --message="<msg>" --output=json`

4. **Apply the Plan**:
   - CLI: `aicommit apply --cwd=<repo> --plan=<planId> --yes --output=json`
   - MCP: `aicommit_plan_apply({ cwd, planId })`

## Error Recovery Rules

- Always check `ok`, `exitReason`, `commitState`, `error.code`, and `error.nextAction`.
- `concurrent_modification` (exit code `8`): files changed after planning — re-run `inspect` and recreate the plan.
- `sensitive_data` (exit code `7`): fail-closed — do not bypass; inform the user of `findings`.
- `split_partial_failure` (`commitState: "partial"`): run `aicommit split status --output=json`, resolve the hook/Git error, then run `aicommit split resume --yes --output=json`.
