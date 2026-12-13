# ADR-001: Queue Ownership & Specialty Architecture

**Status:** Accepted — amended 2026-09-07 (QD-2A: dual-owner axis for doctorless queues, see Addendum)
**Date:** 2026-07-12
**Deciders:** Backend team, Frontend team
**Supersedes:** SSOT queue_tag-based shared queue (removed in PR-26)

---

## Context

The clinic management system supports multiple doctors of the same specialty
(e.g., 3 cardiologists, 6 dentists) and must be extensible to new specialties
(neurology, endocrinology, ultrasound, etc.) without code changes.

Prior to PR-26..PR-28, the system had a **critical architectural contradiction**:

- **Data model** (`DailyQueue.specialist_id` FK → `doctors.id`): queue belongs to **doctor**
- **Service layer** (`get_or_create_daily_queue`): queue belongs to **specialty** (`queue_tag`)

This caused:
- All doctors of the same specialty silently shared ONE queue
- 403 Forbidden when a non-owner doctor tried to call patients
- Meaningless doctor selection in the wizard
- Queue numbers shared across doctors

Additionally, specialty routing was role-based (`User.role = "cardio"`) not
specialty-based (`Doctor.specialty = "cardiology"`), and multiple hardcoded
specialty lists prevented adding new specialties without code changes.

---

## Decision

### 1. Queue Owner: **Doctor** (not specialty)

**DailyQueue belongs to a specific doctor**, identified by `specialist_id`
(FK → `doctors.id`).

- `get_or_create_daily_queue(day, specialist_id, queue_tag)` searches by
  `(day, specialist_id, active=True)` FIRST. `queue_tag` is stored for
  routing/display but does NOT override per-doctor ownership.
- Each doctor has their own independent queue number sequence.
- Historical PR-26 policy allowed same-specialty doctors and Admin to call
  physician queues. That call permission is superseded by the current policy
  in the 2026-12-13 addendum below.

**Rationale:** Patients choose a specific doctor (e.g., "I want Dr. Ivanov"),
not just a specialty. Each doctor needs their own queue to manage their
own patient flow. The `queue_tag` is retained for display board routing
and department-level filtering, but ownership is per-doctor.

### 2. Specialty Source of Truth: **Doctor.specialty** (not User.role)

**`Doctor.specialty`** is the canonical field for specialty identity.

- `GET /auth/me` returns `specialty`, `doctor_id`, `cabinet` for doctor users.
- Frontend `getRoleHomeRoute()` checks `profile.specialty` to route to the
  correct panel (cardiology → `/doctor/cardiology`, etc.).
- `DoctorPanel` reads `specialty` from auth profile and passes it to
  `useDoctorQueue(specialty)` — no hardcoding.
- `User.role` is still used for access control (`cardio`, `derma`, `dentist`
  roles grant access to the corresponding specialty panel), but routing
  is driven by `Doctor.specialty`.

**Known specialties** (`cardiology`, `dermatology`, `dentistry`) have
dedicated panel components (`CardiologistPanelUnified`, etc.).

**Unknown specialties** (e.g., `neurology`, `endocrinology`) fall through
to `DoctorPanel` (generic), which reads `specialty` from the profile and
loads the correct queue.

### 3. Adding a New Specialty: **No code changes required**

The system is designed so that a new specialty (e.g., neurology) can be
added entirely through the admin UI:

1. Admin creates a **Department** (`key="neurology"`)
   → Auto-creates a hidden `QueueProfile` (`show_on_qr_page=False`) and
     default Service (PR-16). The profile is not patient-visible until an
     Admin reviews it and explicitly publishes it.
2. Admin creates a **User** with `role="Doctor"`
   → Auto-creates `Doctor` row with `specialty="general"` (PR-17)
3. Admin edits the **Doctor** → sets `specialty="neurology"` via
   dropdown populated from `/admin/departments` (PR-19)
4. Doctor logs in → `/auth/me` returns `{specialty: "neurology"}`
   → Routes to `DoctorPanel` (generic) → sees neurology-tagged queue
5. After the Admin explicitly publishes the ready profile, the patient scans
   QR → sees "Невропатолог" (name from `QueueProfile.title_ru`)
   → Selects specific doctor → joins that doctor's queue

**What works automatically:**
- Queue creation (per-doctor, via `get_or_create_daily_queue`)
- Wizard service filter (dynamic via `queueProfiles`, PR-25)
- Doctor filter in wizard (by `service.department_key`, PR-23)
- Queue visibility (specialty fallback in `_resolve_queue_allowed_tags`)
- Queue calls use the exact active doctor owner, even when several doctors
  share a specialty

After explicit publication, the QR page displays the specialty name, icon and
color from `QueueProfile`. This visibility step is an Admin action, not an
automatic result of creating a Department.

**What requires a dedicated panel component (optional, not blocking):**
- Specialty-specific clinical features (ECG for cardiology, dental chart
  for dentistry, etc.)
- Until a dedicated panel is built, the generic `DoctorPanel` handles
  queue management, patient calling, and basic visit workflow.

### 4. Components That MUST Be Dynamic

The following components must NOT contain hardcoded specialty lists.
They must derive specialty information from `QueueProfile` or `Doctor.specialty`:

| Component | Source of Truth | Was Hardcoded? | Fixed in |
|---|---|---|---|
| `get_or_create_daily_queue` | `specialist_id` (per-doctor) | Yes (queue_tag dedupe) | PR-26 |
| `call_patient` / `start_visit` / `cancel` | `Doctor.specialty` comparison | Yes (user_id match) | PR-26 |
| `GET /auth/me` | `Doctor.specialty` lookup | Yes (no specialty field) | PR-27 |
| `getRoleHomeRoute` | `profile.specialty` | Yes (homeForUsernames) | PR-27/28 |
| `DoctorPanel` queue load | `profile.specialty` via `getProfile()` | Yes ('general') | PR-27 |
| `_get_clinic_wide_selectable_specialists` | `QueueProfile` records | Yes (hardcoded mapping) | PR-28 |
| `QR_HIDDEN_PROFILE_KEYS` | `QueueProfile.show_on_qr_page` flag | Yes ({"ecg","general"}) | PR-28 |
| `_resolve_queue_allowed_tags` | Fallback `[specialty]` for unknown | Had fallback (OK) | PR-28 (docstring) |
| `_resolve_queue_specialty_variants` | Fallback `[specialty]` for unknown | Had fallback (OK) | PR-28 (docstring) |
| `getWizardDepartmentFilterKeys` | `QueueProfile.queue_tags` (dynamic) | Yes (hardcoded map) | PR-25 |
| `DoctorModal` specialty dropdown | `/admin/departments` | Yes (free text) | PR-19 |
| `UserCreateRequest.role` pattern | Includes `cardio/derma/dentist` | Yes (excluded) | PR-26 |

---

## Consequences

### Positive

- **Multi-doctor clinics work correctly:** 3 cardiologists each have their
  own queue with independent numbers.
- **New specialties work without code changes:** neurology, endocrinology,
  ultrasound, etc. can be added via admin UI.
- **Clear ownership model:** `DailyQueue.specialist_id` is the single source
  of truth for queue ownership.
- **Queue ownership:** a doctor can call only the queue whose exact active
  `Doctor` row is tied to their authenticated user. Matching specialty does
  not transfer call rights.
- **Extensible routing:** unknown specialties fall through to generic
  `DoctorPanel`; dedicated panels can be added incrementally.

### Negative

- **More DailyQueue rows:** each doctor gets their own queue (was: one per
  specialty). For a clinic with 10 cardiologists, that's 10 queues per day
  instead of 1. This is acceptable — each queue is lightweight (a single
  `DailyQueue` row + its `OnlineQueueEntry` children).
- **Display board needs awareness:** if the display board shows one queue
  per specialty, it must now aggregate multiple doctors' queues. This is
  a future enhancement (P3 backlog).
- **EMR skeleton:** new specialties get an empty EMR template (no
  specialty-specific fields like ECG for cardiology). This is a functional
  limitation, not an architectural defect — empty EMR is better than
  hardcoded fields that don't apply.

### Migration Path (for existing clinics)

- **Existing shared queues:** will continue to work — they have a valid
  `specialist_id` pointing to the first doctor. New queues created after
  PR-26 will be per-doctor.
- **No data migration needed:** the schema already has `specialist_id`
  on `DailyQueue`. The fix is in the service layer logic only.
- **Rollback:** reverting PR-26 restores shared-queue behavior (all
  doctors of same specialty share one queue). This is safe but loses
  per-doctor isolation.

---

## Addendum (2026-09-07, QD-2A): Dual-Owner Axis for Doctorless Queues

**Status of this addendum:** Accepted (staged rollout in progress — stage A)
**Supersedes (partially):** the implicit assumption that EVERY `DailyQueue`
belongs to a doctor. The doctor-ownership decision itself is UNCHANGED.

### Context

Since ADR-001, doctorless queues (`lab`, `ecg`, the general fallback) were
served by **synthetic User+Doctor pairs** (`lab_resource` / `ecg_resource` /
`general_resource`, provisioned by migration 0055 and sandboxed by
QD-1.1/QD-1.2 role guards) — a workaround that kept `specialist_id` NOT NULL
at the cost of fake identities leaking into RBAC, user-management and
booking surfaces (the cleanup effort those guards required is exactly the
debt this design retires).

### Decision

`DailyQueue` gains a second nullable ownership axis, `queue_resource_id`
(FK → `queue_resources`), where `queue_resources` is a **reference registry,
not an account**: no User, no role, no login. The terminal state is an XOR —
**exactly one owner** per queue: a doctor (`specialist_id`, with current call
permissions defined by the 2026-12-13 addendum) or a resource
(`queue_resource_id`).

The rollout is staged, one PR per stage:

| Stage | Scope |
|---|---|
| **A (this change)** | Schema EXPAND: `queue_resources` table + nullable `queue_resource_id` + `specialist_id` NULLABLE. No XOR, no uniqueness, no seeds, no runtime switch. Migration `0058`. |
| B | Seed `lab`/`ecg` registry rows + exact-tag-wins duplicate resolution (inventory-before-mutation, loud abort). |
| C | Runtime switch: resolvers, morning pre-create, queue API identity (`DailyQueue.id`), output contract (`owner_kind`), GQL nullable. |
| D | CONTRACT: XOR CHECK + partial active uniqueness (`UNIQUE(day, queue_resource_id) WHERE active AND queue_resource_id IS NOT NULL`). |
| E | Retire the synthetic User+Doctor pairs (paired deletion), remove the bridge vocabulary. |

**The `general` resource is deliberately conditional, not forgotten.** Stage B
seeds `lab` and `ecg` only — the `general` tag becomes a registry row ONLY if
the QD-2B inventory proves it is a real standalone routing tag rather than a
mixed bucket. Its destination is an explicit operator decision (registry row
in a stage-B follow-up, or retirement of general-queue routing with the load
moved to explicit tags) that must land BEFORE stage E can retire
`general_resource` — stage E is gated on zero live references for all three
synthetic pairs, so general queues can never be left without an owner.

### Stage B landing note (2026-09-07, QD-2B — migration 0059)

Stage B landed the seeds from LIVE catalog proof (a tag seeds only when its
active services are homogeneous `requires_doctor = false`) and the
deterministic backfill. Three clarifications the landing made explicit:

- "duplicate resolution" in the table above is **loud abort, never dedup**:
  more than one ACTIVE queue for one `(day, resource tag)` stops the
  migration with a full per-row inventory, and the repair (deactivate or
  reassign) is an explicit operator decision. No QueueEntry merge ever
  happens in stage B — the partial active uniqueness arrives in stage D.
- The backfill is the **dual-ownership bridge**: `specialist_id` keeps
  pointing at the old synthetic Doctor while `queue_resource_id` is set. The
  destination follows `queue_tag` (exact-tag-wins), never the owner username
  — a `general_resource`-owned `lab` queue bridges onto the lab resource.
- Seed configuration **transfers the live synthetic Doctor numbering** (the
  values the queue machinery reads today, not the 0055 constants) with
  display names from the canonical 0055 vocabulary; `default_cabinet` stays
  NULL because no canonical cabinet source exists.

### Stage C landing note (2026-09-07, QD-2C — runtime switch)

Stage C switched the runtime onto the resource axis. The switch is
**conditional on live registry data** — a tag routes onto the resource axis
ONLY while an ACTIVE `queue_resources` row exists for the exact tag
(`laboratory` never resolves the `lab` resource). With no registry row
(empty test DBs, the CI `alembic upgrade head` chain, `general`,
`stomatology`, doctor specialties), every path keeps its legacy behavior
byte-identical — the legacy synthetic fallbacks stay functional until
stage E retires them. Four clarifications the landing made explicit:

- **Tag-first unification** — `get_or_create_daily_queue` (queue_svc, the
  crud wrapper and the visit-confirmation repository) resolves a registry
  tag by `(day, queue_tag)` regardless of owner: the dual-ownership bridge
  from 0059, a resource-owned row and a pre-switch synthetic-owned row are
  ONE routing surface. A specialist-keyed caller (QR token, GQL joinQueue,
  a visit with a doctor) is unified onto that queue instead of forking a
  parallel doctor-owned queue — the pre-QD-2 fork hazard is closed for
  registry tags; doctor tags keep the per-doctor PR-26 contract.
- **New queues are resource-owned** — `specialist_id` NULL +
  `queue_resource_id` + caps from the registry row; the synthetic Doctor is
  no longer resolved by morning pre-create, morning assignment, batch
  create, visit confirmation or the registrar wizard (the QD-2E direction:
  a registry-only catalog no longer needs `general_resource` at all).
- **Output contract** — `DailyQueueOut` grew `owner_kind` ("doctor" |
  "resource"), `owner_display_name` and a `queue_resource` object; the GQL
  `DailyQueueType.specialist` is now nullable with `queue_resource_id` +
  `owner_kind`. The axis is derived from `queue_resource_id` — the bridge
  classifies as resource (the axis that owns routing going forward).
- **Numbering** — `calculate_next_number` floors a resource queue at
  `QueueResource.start_number_online` (the LIVE values 0059 transferred;
  identical to the synthetic's until E), and the GQL advisory lock for a
  registry tag keys on `(tag, day)` instead of `(doctor, day, tag)`.

### Stage D landing note (2026-09-11, QD-2D — migration 0063)

Stage D wrote the ownership contract into the schema:
`ck_daily_queues_owner_xor` (exactly one of `specialist_id` /
`queue_resource_id`) and `uq_daily_queues_active_resource_day`
(`UNIQUE(day, queue_resource_id) WHERE active AND queue_resource_id IS
NOT NULL` — the stage-table predicate verbatim). Four clarifications the
landing made explicit:

- **The bridge closes at D, the vocabulary at E.** The 0059
  dual-ownership bridge (both owners set) was the documented B–C shape;
  stage C made the runtime tag-first, so nothing consults the bridged
  row's `specialist_id` for routing. 0063 therefore CONSUMES the bridge:
  `specialist_id` → NULL on every canonical bridge (owner in the
  synthetic vocabulary, tag matching the linked resource), with the
  full per-row inventory printed to the migration log — the log is the
  audit trail and a pre-D backup is the restore path. Stage E's paired
  deletion of the synthetic pairs now faces zero `daily_queues`
  references and only removes the bridge vocabulary (code + docs).
- **The partial predicate is the contract.** Only ACTIVE resource rows
  participate in the uniqueness: inactive rows and NULL-resource rows
  stay duplicate-legal (history preservation first). The ORM model
  mirrors the predicate on both the PostgreSQL and the SQLite test
  dialect — the test dialect enforces the same partial contract, not a
  stricter full-column unique.
- **The abort taxonomy.** Orphan rows (both owners NULL — the migration
  never invents an owner), ACTIVE (day, resource) duplicates (no dedup,
  the 0059 contract), corrupt tag↔resource links (exact-tag-wins) and
  bridges with a non-synthetic owner (a human doctor's link is never
  severed by a migration) all abort loudly with the full inventory; the
  repair is an explicit operator decision, then re-run.
- **The shape cannot re-enter.** Post-0063 the both-set shape is
  rejected at the DB level (PostgreSQL CHECK) and at the ORM level (the
  SQLite test schema) — a pre-D DATA-only restore into a post-0063
  schema fails on the CHECK loudly; a full backup restore re-runs
  alembic head and the deterministic conversion is a clean no-op on
  the second pass.

### Stage E landing note (2026-09-17, RQ-15.d — migration 0069)

Stage E retired the 0055 synthetic User+Doctor pairs
(`ecg_resource` / `lab_resource` / `general_resource`) by the paired
deletion the stage table prescribes — the terminal state has doctorless
queues owned by `queue_resources` rows, a reference registry with no
User, no role, no login. The pre-state was verified on production by
the 2026-09-12 inventory (`evidence/stage_e_inventory_20260912_rerun.json`:
`general_queues.total = 0`, zero active services on the synthetic
doctors, and exactly ONE inbound FK row across 103 introspected
surfaces — a failed-login probe). Four clarifications the landing made
explicit:

- **All-or-nothing, inventory-before-mutation.** The three pairs are
  resolved as a SET: all present and shape-valid (linked doctor, the
  0055 specialty, the post-0057 'Resource' role, not a superuser) →
  the guarded deletion; all absent → a printed clean no-op (the
  re-deploy path); a PARTIAL set or any shape drift → a loud abort
  with nothing changed. The all-or-nothing invariant is also what
  keeps the downgrade a TRUE inverse.
- **Semantic guards before FK machinery.** ANY `services.doctor_id`
  or `daily_queues.specialist_id` row referencing a synthetic doctor —
  active OR historical — aborts with the per-row inventory: the
  catalog and the queue history are never silently doctor-stripped
  (0063 consumed every canonical bridge, so any survivor is drift).
- **The FK catch-all.** On PostgreSQL every FK surface referencing
  `users.id`/`doctors.id` is enumerated from `information_schema` and
  counted BEFORE the deletion: NO ACTION/RESTRICT or CASCADE surfaces
  with rows abort (the latter because the retirement never silently
  cascade-deletes history), any SET NULL surface other than
  `login_attempts` aborts (a future surface is an operator decision),
  composite FKs abort as unsupported, and the pair's own
  `doctors.user_id` self-reference is excluded. `login_attempts` is
  the only allow-listed SET NULL surface — the designed security
  semantic ("preserve failed attempts even if user deleted"): the
  probe rows survive the deletion ANONYMIZED. Non-PostgreSQL
  dialects skip the introspection with a printed note (the 0066
  dialect-gate precedent); the semantic guards still run.
- **A TRUE-inverse downgrade.** `downgrade` re-provisions the three
  pairs in the exact 0055+0057 shape (username,
  `!disabled:queue-resource` unusable hash, 'Resource' role, the 0055
  specialty mapping, active, caps 1/15) with `ON CONFLICT DO
  NOTHING` — no id invention, no sequence games; the anonymized
  `login_attempts` rows stay anonymized (a downgrade restores PAIRS,
  not per-row audit links).
- **Pair-row locking before the resolution reads (post-merge
  hardening, E-062).** The three User rows and their linked Doctor
  rows are locked `FOR UPDATE` — users first, then doctors, each
  ordered by id — BEFORE the resolution SELECT and every guard runs
  (PostgreSQL; the SQLite scratch harness skips with a printed note,
  the P1-2 dialect-gate precedent). `FOR UPDATE` conflicts with every
  concurrent row writer (a re-purpose of `users.role`, an orphaning
  `doctors.user_id` update) and with the `FOR KEY SHARE` lock an
  FK-referencing INSERT takes on the parent row, so the inventory,
  the guards, and the deletion see ONE stable world: the "verified
  0055 shape" contract holds at DELETE time, not just at CHECK time.
  The rowcount verification and the postcondition re-check stay in
  place as the backstop (defense in depth). Applied in the only
  window where the merged 0069 body may change — BEFORE the
  production application (the operator stage).
- **The locked SET, the provable terminal state, the exact-shape
  downgrade (the E-062 review round).** Three hardenings close the
  gaps a lock-on-rows cannot: (1) the lock selects return the locked
  id sets and the resolution must prove EXACT set equality — a pair
  that appeared AFTER the locks (a concurrent restore of a missing
  half committing between the locks and the read) was never locked,
  and the retirement aborts rather than delete an unlocked row;
  (2) "all three usernames absent" is the already-retired verdict
  only while no ACTIVE Doctor row carries the bridge vocabulary
  without a User link — the `active` flag is the provenance-honest
  discriminator: the sanctioned user-deletion path DEACTIVATES the
  profile before deleting the owner, so an inactive userless
  bridge-specialty row is preserved clinical history ('general'
  doubles as the live `INCOMPLETE_DOCTOR_SPECIALTY` onboarding
  sentinel), while a raw hand-deleted User (the `doctors.user_id`
  FK is ON DELETE SET NULL, nothing deactivates the row) leaves the
  half ACTIVE — and an ACTIVE userless row is drift either way
  (decision #13: the linkage contract) — and the same proof runs
  when the pairs are present, so the bridge vocabulary always
  leaves WITH the pairs; (3) the downgrade verifies an existing
  username field-by-field (hash, role, is_active, is_superuser,
  must_change_password, exactly one linked Doctor, specialty,
  active, caps 1/15) before treating it as the idempotent no-op,
  and a final postcondition re-verifies all three pairs — a
  username captured by a foreign row aborts instead of a silent
  skip.
- **Table locks around the whole verdict window (the E-062 review
  round 2).** Row locks fix only the rows they SEE, so two
  read-to-commit windows stayed open to a concurrent INSERT that
  would silently invalidate the verdict Alembic is about to stamp:
  the already-retired no-op pass (no pair rows exist to lock at
  all — a rival could restore a pair or insert an ACTIVE userless
  bridge Doctor after the final guard read), and the downgrade's
  postcondition window (a rival could delete a just-restored pair
  after the final read). Both migrations now OPEN the transaction
  with `LOCK TABLE users, doctors IN SHARE ROW EXCLUSIVE MODE`
  (PostgreSQL; the SQLite scratch harness skips with a printed
  note): SHARE ROW EXCLUSIVE conflicts with every
  INSERT/UPDATE/DELETE (ROW EXCLUSIVE) on the two tables, while
  plain readers (ACCESS SHARE) and row-lockers (ROW SHARE) are
  unaffected — from the first statement to the commit, no
  concurrent writer can land inside the window, and the stamped
  verdict is true of a world no concurrent writer can change. The
  P2-1 set-equality guard stays as defense-in-depth beneath the
  table lock.

The runtime half needed no code change: since the QD-2E cutover
(0066, RQ-15.b) the owner resolution is fail-closed
(`queue_owner_policy`) and the internal-account guards are ROLE-based,
not username-based (the gate-5 vocabulary ruling) — deleting the rows
leaves no dangling vocabulary in runtime code. The 0056/0057
'Resource' role machinery stays: it guards any FUTURE internal account
the operator may provision.

### Guidance for readers of this ADR

Anything that routes, authorizes, or reports on queues must treat ownership
as **doctor XOR resource** from stage C onward. "Every `DailyQueue` belongs to
a doctor" in the sections above now reads "every **doctor** queue belongs to
a doctor; **doctorless** queues belong to a `queue_resources` row." During
stages A–B both axes coexist at the schema level and no production path
writes a resource-owned row; stage D enforces the XOR at the DB level.

### Migration Path

- `0058_queue_resource_expand` (stage A): additive DDL; strict downgrade
  (re-tightening `specialist_id` NOT NULL fails loudly if resource-owned
  rows exist — history preservation first).
- `0063_queue_resource_contract` (stage D): consumes the dual-ownership
  bridges (`specialist_id` → NULL on canonical rows) and adds the XOR
  CHECK + partial active uniqueness; the downgrade drops both
  constraints and does NOT restore consumed bridge links (the upgrade
  log inventory is the audit trail).
- Existing doctor-owned rows: byte-compatible, untouched at every stage.
- Synthetic identities: removed only in stage E, after zero references
  (`0069_sentinel_pair_retirement` — the paired deletion with the guard
  taxonomy above; a pre-E backup is the restore path, the migration log
  inventory is the audit trail).

---

## Addendum (2026-12-13): Exact Queue Call Ownership

The historical PR-26 and QD-2 text above described broader call permissions.
This addendum supersedes those permissions for physician-owned queues.

- A physician queue call requires an active `Doctor` row linked to the
  authenticated user and an exact match with `DailyQueue.specialist_id`.
  A matching specialty, a shared department, or an Admin/Registrar role does
  not grant call access.
- Admin and Registrar cannot call physician-owned queues through HTTP,
  GraphQL, display WebSocket, batch `status="called"`, QR/legacy routes, or
  Telegram `/call`.
- A doctor may call their own queue buckets, including multiple tagged
  queues. Selecting another doctor as a replacement requires an explicit
  transfer of queue entries before that doctor can call them.
- Admin access to a pure resource-owned queue remains limited to routes that
  already permit Admin calls. Resource queue authorization does not grant
  access to physician-owned queues.
- Nurse call flows remain governed by their existing nurse queue ownership
  policy. This decision does not change those endpoints or services.
- Registrar and Admin retain reception open/close actions. Those actions do
  not grant call-next permission on physician queues.
- Authorization runs before a queue entry changes state or a call event is
  emitted. A denied call leaves the queue entry unchanged.

## References

- PR-26: `get_or_create_daily_queue` per-doctor fix + historical same-specialty 403 removal
- PR-27: `/auth/me` returns specialty; `getRoleHomeRoute` uses specialty
- PR-28: Dynamic specialty mapping from QueueProfile; removed hardcoded lists
- PR-25: Dynamic wizard department filter from queue profiles
- PR-23: Doctor filter by service department in wizard cart
- PR-19: DoctorModal specialty dropdown from `/admin/departments`
- PR-16: Auto-create QueueProfile on Department create
- PR-17: Auto-create Doctor row on User create with role=Doctor
- Audit: `/home/z/my-project/download/MULTI_DOCTOR_SPECIALTY_AUDIT.md`
