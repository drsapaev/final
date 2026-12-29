# DevBrain Memory Routing

This file routes durable repository memory and machine-local task memory without turning every observation into global policy.

For component responsibilities and boundaries, use `docs/devbrain/DEV_BRAIN_ROLE_MAP.md`.

## Core Rule

Use the [routing table](#routing-table) to select one primary destination. The [automatic memory protocol](AUTOMATIC_MEMORY.md) covers exact task IDs, linked worktrees and reviewed facts. A checkpoint cannot grant permission, change policy or supersede current source and tests. Keep secrets, patient data, transcripts and raw tool output out of memory.

## Capture Template

Use `docs/devbrain/MEMORY_CAPTURE_TEMPLATE.md` before promoting a chat observation, PR lesson, audit finding, or routing failure into durable DevBrain memory. The template forces the agent to name evidence, target layer, reindex need, validation command, and stop conditions before editing memory.

For local note creation, use:

```powershell
.\scripts\devbrain_new_memory_note.ps1 -Target logs -Title "short memory note title"
```

Use `-Preview` to verify the target path without writing a note. The helper only creates a routed AI Factory note; it does not promote facts into `PROJECT_MEMORY.md`, update `agent_gate.py`, refresh indexes, or mark retrieval status fresh.

For intentional memory-health canaries, use
`docs/devbrain/MEMORY_PROBE_PROTOCOL.md`. Memory probe entries belong in
`.ai-factory/logs/memory-probes.md` unless a repeated lesson from the probe must
be promoted through the normal routing table.

### Automatic task memory protocol

Follow [AGENTS.md](../../AGENTS.md) and [the helper protocol](AUTOMATIC_MEMORY.md). Begin a new substantive assignment once. Continue by exact task ID. Keep one writer and checkpoint verified progress at milestones, blockers, handoffs and completion. Independent clones have separate local stores.

## Memory Targets

Keep mandatory rules short. Record durable ownership decisions in `PROJECT_MEMORY.md` and source-backed facts in `memory/curated.json`. For the latter, [verify every pin](AUTOMATIC_MEMORY.md#portable-curated-knowledge) before promotion. A local hint is never a basis for deployment or system-health claims.

Use AI Factory notes for task-specific evidence. Dossiers describe scope and stop conditions. Patch notes preserve history without changing ownership. An enforceable change to a gate needs a focused regression case. A new CI check must prove the relevant behavior.

## Routing Table

| Knowledge type | Memory target | Update trigger | Reindex needed | Validation |
| --- | --- | --- | --- | --- |
| One-off task observation | Local task checkpoint or `.ai-factory/logs` / `.ai-factory/dossiers` | Resume state or useful context from one task | No for local checkpoints; legacy index only by explicit request | `run_devbrain_memory.ps1 -Action Recall` or dossier review |
| Portable source-backed fact/lesson | `docs/devbrain/memory/curated.json` | Confirmed fact should travel with Git | No | Helper recall/export plus anchor hash and source review |
| Repeated ownership fact | `docs/devbrain/PROJECT_MEMORY.md` | Same fact affects multiple tasks | No for normal work; legacy index only by explicit request | Source/test review; default `devbrain_refresh_memory.ps1` |
| Durable agent behavior rule | `AGENTS.md` | Rule must affect all agents before editing | No for normal work; legacy index only by explicit request | `git diff --check`; default regression matrix |
| Retrieval/index status | `docs/devbrain/DEVBRAIN_STATUS.md` | Explicit diagnostic or artifact metadata changes | No; historical status text does not make an index fresh | `devbrain_inventory.ps1 -IncludeRetrieval`; inspect artifact metadata |
| Repeated gate misroute | `ai/langgraph/scripts/agent_gate.py` plus acceptance scenario | Same routing bug appears more than once or hits risky domain | No for default checks | `devbrain_acceptance.ps1`; default regression matrix |
| Risky domain stop condition | `AGENTS.md`, `PROJECT_MEMORY.md`, or `agent_gate.py` | Stop condition should be durable | No | Gate acceptance; targeted scenario |
| Historical patch evidence | `.ai-factory/patches` | PR/patch completed and evidence may matter later | No | Patch note review; PR checks |
| Graph-heavy research | `.ai-factory/dossiers` | Context packet needed for multi-file/risky task | No | Dossier has anchors, first-touch, validation |
| LlamaIndex source lookup | Dormant legacy manifest/index | Explicit request to maintain local lexical retrieval | Only for that local index | `devbrain_refresh_memory.ps1 -RefreshRetrieval`; review ignored artifact metadata |
| LightRAG relationship concept | Dormant legacy manifest/graph | Explicit request to maintain local relationship retrieval | Only for that local graph/artifacts | `devbrain_refresh_memory.ps1 -RefreshRetrieval`; review ignored artifact metadata |
| PR evidence discipline | `.github/pull_request_template.md`, PR gate scripts, workflows | Review evidence requirement changes | No | PR review gate; CI |

## Promotion Rules

Promote only repeated or reusable facts supported by current code, tests, migrations or runbooks. Use `.\scripts\devbrain_refresh_memory.ps1` for the default file-backed checks. Check the [status guide](DEVBRAIN_STATUS.md) for coverage and limits.

## Retrieval Refresh Rules

[LlamaIndex and LightRAG remain dormant](../architecture/ADR-0007-lightrag-dormant.md). Normal changes, including safety rules, need no reindex. Only on explicit request, inspect existing artifacts with `-IncludeRetrieval` or maintain ignored local artifacts with `.\scripts\devbrain_refresh_memory.ps1 -RefreshRetrieval`. A diagnostic does not create a missing graph or prove product readiness.
