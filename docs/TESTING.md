[<- Previous Page](AI_MODULE.md) | [Back to README](../README.md) | [Next Page ->](DEPLOYMENT.md)

# Testing

## Vitest: Fake Timers Rule

**Any test file that calls `vi.useFakeTimers()` MUST call `vi.useRealTimers()` in `afterEach` or `afterAll`.**

[Vitest configuration](../frontend/vitest.config.ts) uses forks, one worker and file isolation. Restore timers between tests, including tests in the same file. The August 2026 shutdown incident (`9706ecda`) predates the current settings.

### Correct pattern

```ts
describe('myFeature', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers(); // ← REQUIRED
  });

  it('does something with timers', () => { ... });
});
```

### Enforcement

- A global safety net in `src/test/setup.ts` calls `vi.useRealTimers()` in `afterEach`.
- An ESLint custom rule (`custom/no-fake-timers-without-cleanup`) enforces this at lint time. Files with `vi.useFakeTimers()` but no `vi.useRealTimers()` in `afterEach`/`afterAll` will fail the lint check.

## Focused checks

Run from the isolated worktree root on Windows unless the table specifies `frontend`. Use the repository launchers for Python and pytest. Confirm a [disposable test environment](runbooks/LOCAL_DEV_ONBOARDING.md) first. Pick affected checks and follow [validation by impact](runbooks/STAGING_VALIDATION.md#choose-verification-by-change-impact).

| Area | Command |
| --- | --- |
| Routing (frontend) | `npm.cmd run test:run -- src/routing/__tests__/routeContract.test.ts` |
| Frontend build (frontend) | `npm.cmd run build` |
| AI component (frontend) | `npm.cmd run test:run -- src/components/ai/__tests__/AIAssistant.test.tsx` |
| Backend contract | `.\scripts\run_backend_pytest.ps1 tests/test_openapi_contract.py -q` |
| Agent tooling | `.\scripts\run_python.ps1 -m unittest scripts.tests.test_devbrain_memory scripts.tests.test_development_guidance` |

## Interpreting results

- [pytest.ini](../backend/pytest.ini) registers `asyncio`. Diagnose today's collection and plugin errors using the selected interpreter. A registered marker alone cannot prove a test ran.
- Check the current migration heads and history before an authorized upgrade on a disposable database. A previous recovery session's revision or local permissions do not describe another machine.
- Use synthetic roles for browser checks. Report failures, skipped cases and unavailable services separately from passes. Targeted checks do not establish full-suite or release readiness.

## Minimum Critical Flow Tests

- Registrar creates patient and visit.
- Patient enters queue.
- Doctor calls patient and saves EMR.
- Payment is created and callback is processed idempotently.
- Reports update.
- Role access and cross-patient denial paths are enforced.
- Telegram notification path is mocked.
- AI suggestion stays draft-only and requires approval.

## See Also

- [Recovery Plan](RECOVERY_PLAN.md)
- [API](API.md)
- [Deployment](DEPLOYMENT.md)
