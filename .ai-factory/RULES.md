# Project Rules

> Short, actionable rules and conventions for this project. Loaded automatically by $2.

## Rules

- Use matching skills when they help the authorized task, prefer canonical project skills under `.agents/skills`, and keep substantive progress recoverable without turning skill selection or plan recording into an approval step.
- When an OpenHands-style workflow or compatible agent environment is available, keep implementation progress, completed steps, blockers, and next actions recorded in a resume-friendly format instead of relying on memory.
- For auth or smoke work, first verify the isolated target. Use only authorized synthetic roles and private test access. Never extract credentials from live data or auth responses. Stop if the target or access is uncertain. Follow [authentication policy](../docs/AUTHENTICATION_SECURITY_POLICY.md).
- Never surface raw browser network failures like `Failed to fetch` to users when a clear, localized recovery message can be shown instead.
- Never hardcode backend origins or legacy ports in frontend fetch calls; use the shared runtime URL helper (`buildApiUrl` / `buildWsUrl`) so browser smoke stays aligned with the canonical backend port (`18000` in the local stack).
- Port `18000` is the default for a dedicated local workstation and is reserved on the clinic host. Follow [environment selection](../docs/runbooks/LOCAL_DEV_ONBOARDING.md) and the assigned isolated ports. Never reuse an unknown listener or infer environment from a port.
- User-facing network failures should use the shared localized pattern `Не удалось ... Проверьте соединение и попробуйте снова.` unless the screen explicitly needs a more specific server response.
- For non-trivial implementation work, use a short `step -> verify` loop, keep assumptions explicit, and prefer the smallest patch slice that satisfies the requested behavior over speculative abstractions or adjacent cleanup.
- For substantial clinic frontend UI/UX work, use `.ai-factory/skill-context/clinic-ui-ux-master/SKILL.md` as the AI Factory bridge and `.agents/skills/clinic-ui-ux-master/SKILL.md` as the canonical source of truth.
- Do not import runtime UI from `frontend/src/components/emr`; use `EMRContainerV2` and the v2 section primitives under `frontend/src/components/emr-v2/sections` instead. The legacy `SingleSheetEMR` and old EMR folder are retired.
- When sweeping React `prop-types`, treat runtime helpers and shared UI outside `emr-v2` as part of the same pass; do not leave obvious prop validation gaps behind when a file is already being touched.
- Shared singletons and providers must import `frontend/src/api/client.ts` statically rather than through dynamic `import()` to avoid Vite chunking warnings and keep the API client singleton stable.
- Reuse the user's accepted decisions and permissions; resolve routine reversible implementation choices autonomously and ask only for consequential missing decisions or explicit approval requirements under `AGENTS.md`.
- Continue authorized isolated work from fresh `origin/main` when production-main synchronization or deployment is blocked; preserve foreign files and retain all mandatory gates, hooks and production guards.
- After a revision change, reuse passed verification only when its inputs are demonstrably unchanged. Follow [change impact and evidence reuse](../docs/runbooks/STAGING_VALIDATION.md#carry-forward-passed-checks-after-a-revision-change) and run the required revision-specific checks.
