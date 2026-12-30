# CodeGraph, DevBrain, Archify and OpenAPI

Run from the repository root. This is optional development tooling. It has no application startup step. Use a trusted checkout with the real Git origin for drsapaev/final. Archify rejects an unrelated origin. The adapter accepts the current clone and its registered worktrees only.

## Install

Use Windows x64 or Linux x64 (Ubuntu with glibc), Git, Python 3.11+, Node.js 18.19+ (prefer a maintained LTS) and npm. PowerShell 7.2+ provides the Windows launcher. For Codex Cloud run the Linux install during setup with npm registry access. The queries need no network. Install per checkout hosting the adapter.

```sh
npm ci --prefix tools/codegraph --include=optional --ignore-scripts --no-audit --no-fund
python3 -B -E -s -S scripts/devbrain_codegraph.py status --worktree .
```

```powershell
npm.cmd ci --prefix tools/codegraph --include=optional --ignore-scripts --no-audit --no-fund
$cg = './scripts/run_devbrain_codegraph.ps1'
& $cg -Action Status -Worktree .
```

Require `builder=ready` (pinned CodeGraph 1.6.7 with embedded Node) and TypeScript 6.0.3 in the locked install. npm can silently omit optional binaries. Stop and check the OS, architecture and registry if the builder is missing. A fresh clone should have `index.state=missing`.

## Read-only use

In a readOnly session run the Python queries directly. Outside it, use the standalone npm Codex CLI (tested Windows and Linux version 0.180.0, install with `npm install -g @openai/codex@0.180.0` if needed). On Windows set REPO_PYTHON to a trusted sandbox-readable Python executable if python.exe on PATH is unsuitable. The launcher uses the built-in read-only profile and fails closed. Do not retry sandbox failures with broader permissions.

```powershell
& $cg -Worktree . -Action Status -CodexReadOnly
& $cg -Worktree . -Action Lookup -Symbol record_payment -CodexReadOnly
& $cg -Worktree . -Action Route -Method POST -Path /api/v1/billing/payments -CodexReadOnly
& $cg -Worktree . -Action Client -File frontend/src/components/admin/BillingManager.tsx -Line 227 -CodexReadOnly
```

```sh
codex sandbox -P :read-only -C "$PWD" -- python3 -B -E -s -S scripts/devbrain_codegraph.py status --worktree .
# Inside the readOnly session
python3 -B -E -s -S scripts/devbrain_codegraph.py lookup --symbol record_payment --worktree .
python3 -B -E -s -S scripts/devbrain_codegraph.py route --method POST --path /api/v1/billing/payments --worktree .
python3 -B -E -s -S scripts/devbrain_codegraph.py client --file frontend/src/components/admin/BillingManager.tsx --line 227 --worktree .
```

Add `-TaskId` or `--task-id` with the exact ID from DevBrain Begin for this assignment. Initialize task memory in the authorized writable session before sandbox use. Follow [automatic memory](AUTOMATIC_MEMORY.md). Without an ID only curated repository evidence is used. Check DevBrain state separately. A missing task or conflicting records cannot establish ownership.

Check Git status including untracked files yourself. The adapter dirty flag covers tracked changes. Compare worktree, index_path, revision with the target root, its own `.scratch/devbrain-codegraph/index.db` and HEAD. Only use graph edges when clean and ready. Otherwise inspect source and tests. Lookup can fall back to source. Route and Client require clean tracked files and verify backend/openapi.json, generated paths and router source. Direct imports are a bounded scan. Resolved edges retain raw conflicts. Unknown prefixes, excluded routes, slash differences and ambiguous matches require manual review. Archify verifies citations only.

### Hosted Codex Cloud limitation

In hosted Codex Cloud, automatic discovery, locked installation and an explicitly requested foreground index build were verified on a published clean checkout. Running graph-powered queries through the nested read-only Codex CLI remains unverified: CLI 0.172.0-alpha.2 can reject the masked app-server socket directory before command execution (upstream [openai/codex#53799](https://github.com/openai/codex/issues/53799)). This is a platform limitation, not proof of a graph or repository defect. The Windows protected queries and Ubuntu CLI checks are separate evidence.

If this occurs, stop the graph query and use current source, tests, DevBrain and OpenAPI for ownership and contract evidence. Do not change the masked directory, interpreter identity, sandbox policy or permissions, and do not substitute an ordinary writable graph invocation. Report graph queries as unavailable, not verified. A ready index alone does not prove graph-query acceptance. Resume protected graph queries only when the platform provides a supported readOnly session or nested mode and a harmless protected command plus the actual queries pass. Index builds remain explicit foreground operations only.

## Explicit build and rollback

Only after an explicit request for that worktree, outside readOnly, run once in the foreground and wait. Use either `& $cg -Action Index -Worktree .` or `python3 -B -E -s -S scripts/devbrain_codegraph.py index --worktree .`. Force requires separate explicit authorization. The input is an archive of tracked HEAD. No startup indexing, watchers, hooks, daemons or scheduled refresh. Do not share caches or commit generated files, local memory, credentials or data.

To roll back, stop invoking the adapter and revert the integration commit through review. Remove only the dedicated tools/codegraph/node_modules installation if desired. Leave existing worktree caches and DevBrain memory alone.

## Verification

Use pytest in a development environment. On Windows run Python through scripts/run_python.ps1 with the corresponding PythonArgs. From a clean tree run the following.

```sh
python3 -m pytest -q scripts/tests/test_devbrain_codegraph.py scripts/tests/test_devbrain_memory.py
node --test scripts/tests/test_devbrain_archify.mjs
```

The synthetic tests do not build a real index. Windows-specific access errors are exercised only on Windows. For the original 30 HTTP controls, use a readOnly sandbox, a trusted existing task and the clean indexed target at `354175777cccda4563ee3e46965e720911e2290f` in the same clone. Run `python3 -B tools/codegraph/verify.py --worktree "$TARGET" --task-id "$TASK_ID"`. Source lines are revision-specific. Never substitute another tree's database. These checks do not resolve known application discrepancies or replace the mandatory gate.
