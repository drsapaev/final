# Telegram group acceptance for Draft #4356

The manual workflow `staging-telegram-group.yml` is support tooling only.
Review and land it on main independently of the application change. Keep
the protected environment restricted to main. Do not use a PR branch to
run with secrets. No live execution is implied by preparing this workflow.

## Before dispatch

- Confirm the owner has authorized this window, one group reply, the two
  consenting accounts, the forum and topic, and temporary registration
  and removal on @kosmed_staging_bot. Quiesce other staging traffic and
  webhook managers for the whole window. Do not run a polling consumer.
- Use a closed synthetic forum. Record the old keyboard state on accounts A
  and B and in a control topic. Do not create a real patient or share a
  contact. A missing pre-existing keyboard makes removal inconclusive.
- In staging-integrations provision STAGING_TELEGRAM_FORUM_ID (negative),
  STAGING_TELEGRAM_TOPIC_ID and STAGING_TELEGRAM_ACTOR_ID (positive, A).
  Do not substitute the private chat automatically. Use the dedicated
  STAGING_TELEGRAM_BOT_TOKEN and STAGING_MINIAPP_TUNNEL_TOKEN. Never paste
  identifiers or tokens into workflow inputs, issues, logs or screenshots.
- Verify no other connector serves miniapp-staging.finalclinic.fyi and its
  dedicated tunnel targets http://127.0.0.1:18086. Use no production DNS,
  token, tunnel, deployment, database, data or worker.
- The reviewed application pin is e7ab04206a327f77a4ce8cbfe4838c8cd089206c.
  Verify current PR checks and review before use. If HEAD moves, update
  all pins through review. Do not accept a caller-supplied checkout ref.

## One run

The owner dispatches **Isolated Telegram forum acceptance 4356** once
from main with the matching full source SHA and the authorization box.
Wait for READY in the Actions log. In the authorized topic, A sends
`/start@kosmed_staging_bot` once. B and the control topic stay idle.
Do not retry manually or use messages with personal details.

Expected result is one neutral bilingual reply to that exact message in
that topic with the staging bot's private link. No profile, language
keyboard or private details may appear. Check the old keyboard is removed
only for A in that topic. Check B and the control topic remain unchanged.
Record only pass, fail or inconclusive for each observation, plus SHA and
run link. Backend acknowledgement alone cannot certify Telegram rendering
or delivery. No automatic retry on an uncertain send.

## Shutdown and recovery

Only the unique URL for the current run may be removed. The controller
starts cleanup on acceptance, interruption, error or 25 minutes from
READY, whichever comes first. After verifying registration the controller
writes one deadline to a disposable volume. The gateway reads it using
the same runner clock and refuses delivery before readiness or at expiry.
HTTPS setup and registration do not consume the operator's window.
The connector exits with the shell. Always-run steps
recheck cleanup and tear down disposable volumes. An independent recovery
job tries the same ownership check after failure. Never clear pending
updates. A nonempty queue or changed webhook fails the run.

If GitHub or Telegram is unavailable, cleanup may require operator
intervention. Freeze the next run. Use protected staging backend access
to verify getMe and getWebhookInfo. Compare the exact path with the
original scope job's route in a trusted context. Reconstruct the route as
the first 32 lowercase hex characters of SHA-256 over the ASCII string
`drsapaev/final/RUN_ID/WORKFLOW_SHA` without newline. Use the original
main workflow commit and numeric run ID, not the PR SHA. If unavailable or
different, stop and escalate. For a confirmed match use the reviewed
controller in cleanup mode with the original GROUP_ROUTE and staging
credentials only. Verify an empty URL, report pending count separately,
and ensure the connector and stack are gone. Never dispatch a second
acceptance to recover a prior run. No change to production is required.
