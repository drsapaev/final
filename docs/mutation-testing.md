# Mutation Testing Guide

The authoritative execution and score gates are in
[Mutation Testing (Nightly)](../.github/workflows/mutation.yml). Mutation
coverage is a separate improvement goal, not proof of complete application
coverage or release readiness.

## Current scheduled checks

| Suite | Runtime and tool | Enforced regression floor |
| --- | --- | --- |
| Backend | Python 3.12, mutmut 3.8.1 | 35% |
| Frontend | Node.js 24, Stryker 10.0.0 and its Vitest runner 10.0.0 | 70% |

The scheduled workflow runs daily at **02:00 UTC**. It also supports manual
`workflow_dispatch`, but manual runs do not qualify for the scheduled-night
ratchet evidence. Refer to the workflow for the exact current pins, thresholds,
preparation steps and output paths; this guide does not override them.

## Backend (Python) — mutmut

The configuration is already in [`backend/pyproject.toml`](../backend/pyproject.toml)
under `[tool.mutmut]`. Do not add a second configuration. Current mutmut 3
uses `source_paths`, `only_mutate`, and `pytest_add_cli_args_test_selection`,
not the old `paths_to_mutate` / `tests_dir` configuration or the removed
`--paths-to-mutate` CLI flag.

The source scope is `app/`, with mutations restricted by `only_mutate` to:

- `app/crud/appointment.py`
- `app/crud/payment.py`
- `app/crud/queue.py`
- `app/crud/emr.py`

The configured test selection includes `tests/unit/` and `tests/integration/`
with explicitly documented deselections for the mutation sandbox. The normal
backend test job is separate. Do not silently remove a deselection because
an ordinary pytest run passes: its sandbox compatibility and actual mutation
value must be reviewed. [#2775](https://github.com/drsapaev/final/issues/2775)
tracks one such deferred test-selection review.

A comparable backend mutation run requires the exact candidate and the
isolated PostgreSQL/Redis setup and repository-artifact mirrors described by
the nightly workflow. The workflow executes `mutmut run` from `backend/`,
with pipe failure propagation, and saves `backend/mutmut-output.txt`. It then
uses [`scripts/parse-mutmut-score.py`](../scripts/parse-mutmut-score.py) with
the explicit 35% floor. It uploads the `mutmut-report` artifact. Do not use a
working clinic database or a production environment for these checks.

The parser's score is based on killed, survived and timeout results (with
suspicious mutants counted as survived and timeouts counted in the passed
numerator). `no_tests` mutants are not in that denominator. Track their count
independently; an improving score does not establish coverage of untested
mutants. The parser's standalone default of 80% is not the nightly CI floor.
The longer-term quality target remains 80% on critical backend modules.

### Regression-floor history

The original 30% floor was raised to 35% in [PR #4318](https://github.com/drsapaev/final/pull/4318)
after five consecutive qualifying scheduled runs (#194–#198, December 25–29,
2026). The [first post-merge scheduled run #199](https://github.com/drsapaev/final/actions/runs/52717627448)
passed at the merged thresholds, and the [decision issue #2773](https://github.com/drsapaev/final/issues/2773#issuecomment-8225809022)
was closed. The frontend floor remained 70%. A later increase needs its own
reviewed evidence series and decision; neither this guide nor an isolated
local run changes the floor.

## Frontend (TypeScript) — Stryker

The canonical [`frontend/stryker.conf.mjs`](../frontend/stryker.conf.mjs)
mutates four state machines, four invariant modules, and three mappers.
It uses Vitest, per-test coverage analysis and a break threshold of 70%.
The workflow installs the pinned Stryker packages and applies the repository's
[`patch-stryker-vitest5.mjs`](../scripts/patch-stryker-vitest5.mjs) compatibility
patch before invoking Stryker. The output is independently checked by
[`scripts/parse-stryker-score.js`](../scripts/parse-stryker-score.js) at the
70% floor using `frontend/reports/mutation/mutation.json`; the workflow uploads
the `stryker-report` artifact.

## What mutation testing catches

Mutation testing evaluates whether existing tests detect deliberate, small
code changes (mutants):

| Mutant type | Example | What it tests |
| --- | --- | --- |
| Arithmetic | `a + b` → `a - b` | Math correctness |
| Comparison | `>` → `>=` | Boundary conditions |
| Boolean | `true` → `false` | Logic branching |
| Conditional | `if (x)` → `if (true)` | Dead code |
| String | `"error"` → `""` | Error messages |
| Array | `[1,2,3]` → `[]` | Array handling |

Surviving or uncovered mutants warrant focused review and relevant regression
tests; they are not by themselves proof of an application defect. Stryker also
excludes string-literal mutations in the current configuration.

Full mutation runs are deliberately scheduled rather than run on every PR.
Changes to measurement inputs, deselections, workflow steps or score parsers
belong in separately reviewed work with evidence from the exact changed
candidate. Do not reintroduce obsolete weekly jobs, change guards, or broaden
coverage by silently altering the measurement methodology.
