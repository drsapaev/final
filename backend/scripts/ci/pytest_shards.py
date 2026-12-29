"""Split pytest's normal selection across four runners, then prove full coverage."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from zlib import crc32

GROUPS = range(1, 5)

# Pinned inputs keep the four runners and the inventory verifier independent
# of local caches. Runs 52554305251 (both attempts), 52561424474 and
# 52562921723 include the faster schema fixtures; the last adds coverage.
# Sum intervals between consecutive pytest results by file within each main
# suite. The first result has no preceding interval. Recompute BOTH tables
# together: only rounded median durations >=10s move, others retain CRC groups.
# Baselines sum unrounded medians for the remaining files, rounded per group,
# plus 45s in group 3 for its separate PostgreSQL and smoke checks.
BASELINE_SECONDS = {1: 240, 2: 220, 3: 336, 4: 231}
MODULE_SECONDS = {
    "tests/integration/test_public_booking_attempt_recovery_concurrency_pg.py": 64,
    "tests/integration/test_notification_subject_nonowner_pg.py": 56,
    "tests/unit/test_lab_seed_cache_identity.py": 42,
    "tests/integration/test_public_booking_request_concurrency_pg.py": 33,
    "tests/integration/test_cart_doctor_eligibility_lock_pg.py": 32,
    "tests/integration/test_rq14a1_db_unique_pg.py": 29,
    "tests/integration/test_manual_deposit_receipts.py": 26,
    "tests/integration/test_rq17_owner_invariant.py": 26,
    "tests/integration/test_notification_subject_postcommit_pg.py": 24,
    "tests/integration/test_patient_birth_precision_writers_pg.py": 24,
    "tests/integration/test_daily_queue_lock_parity_pg.py": 22,
    "tests/integration/test_docsched_price_catalog_races_pg.py": 22,
    "tests/integration/test_nurse_v2_foundation_pg.py": 22,
    "tests/test_lab_reporting_api.py": 22,
    "tests/integration/test_registrar_edit_patient_visit_locks_pg.py": 21,
    "tests/integration/test_visit_completion_evidence.py": 21,
    "tests/integration/test_record_payment_concurrency.py": 20,
    "tests/unit/test_nurse_workplace_service.py": 20,
    "tests/integration/test_telegram_appointment_callback_pg.py": 19,
    "tests/integration/test_provider_attempts_service_pg.py": 18,
    "tests/integration/test_queue_resource_runtime_switch.py": 17,
    "tests/integration/test_billing_auto_invoice_fencing_pg.py": 16,
    "tests/integration/test_price_override_approval_binding_pg.py": 16,
    "tests/integration/test_price_override_request_binding_pg.py": 16,
    "tests/integration/test_qr_queue_full_update.py": 15,
    "tests/test_openapi_contract.py": 15,
    "tests/unit/test_lab_v2_operations.py": 15,
    "tests/integration/test_notification_subject_transfer_sqlite.py": 14,
    "tests/integration/test_queue_cabinet_reassignment_apply_pg.py": 14,
    "tests/unit/test_patient_portal_jwt_api.py": 14,
    "tests/integration/test_doctor_general_queue.py": 13,
    "tests/integration/test_lab_results_lineage_migration.py": 13,
    "tests/integration/test_telegram_notifications_private_scope.py": 13,
    "tests/integration/test_activation_concurrency_pg.py": 12,
    "tests/integration/test_docsched_price_override_and_inactive.py": 12,
    "tests/integration/test_rq16c_direction_public_address_pg.py": 12,
    "tests/unit/test_notification_template_render_security.py": 12,
    "tests/integration/test_cashier_appointment_source_locks_pg.py": 11,
    "tests/unit/test_password_reset_transport.py": 11,
    "tests/unit/test_service_execution_model.py": 11,
    "tests/integration/test_encounter_appointment_writers.py": 10,
}


def timed_groups(seconds: dict[str, int], baseline: dict[int, int]) -> dict[str, int]:
    """Place each expensive module whole, longest first, with stable ties."""
    loads = baseline.copy()
    assignments = {}
    for path in sorted(seconds, key=lambda name: (-seconds[name], name)):
        group = min(GROUPS, key=loads.__getitem__)
        assignments[path] = group
        loads[group] += seconds[path]
    return assignments


_TIMED_GROUPS = timed_groups(MODULE_SECONDS, BASELINE_SECONDS)


def file_group(path: str) -> int:
    if path in _TIMED_GROUPS:
        return _TIMED_GROUPS[path]
    # Preserve the original assignment for new and unprofiled files.
    return 1 + crc32(path.encode(), 4) % len(GROUPS)


def partition(nodes, group):
    kept, other = [], []
    for node in nodes:
        bucket = kept if file_group(node.partition("::")[0]) == group else other
        bucket.append(node)
    return kept, other


def write_inventory(path, collected, selected, started):
    # Compare complete IDs in memory only. Parametrized IDs can contain test data.
    if not selected or Counter(selected) != started:
        raise ValueError("Empty group or pytest did not run its exact selection")

    def by_file(nodes):
        return Counter(node.partition("::")[0] for node in nodes)

    record = {"collected": by_file(collected), "ran": by_file(selected)}
    path.write_text(json.dumps(record, sort_keys=True), encoding="utf-8")


def run(group: int, output: Path) -> int:
    import pytest

    collected, selected = [], []
    started = Counter()

    class GroupPlugin:
        @pytest.hookimpl(trylast=True)
        def pytest_collection_modifyitems(self, config, items):
            # Run after marker filtering, in particular pytest.ini's "not gate_d".
            collected.extend(item.nodeid for item in items)
            kept, _ = partition(collected, group)
            selected.extend(kept)
            included = set(kept)
            removed = [item for item in items if item.nodeid not in included]
            items[:] = [item for item in items if item.nodeid in included]
            config.hook.pytest_deselected(items=removed)

        def pytest_runtest_logstart(self, nodeid, location):
            started[nodeid] += 1

    status = pytest.main(["tests/"], plugins=[GroupPlugin()])
    if status == pytest.ExitCode.OK:
        write_inventory(output, collected, selected, started)
    return int(status)


def verify(directory: Path) -> int:
    expected = None
    total = 0
    for group in GROUPS:
        path = directory / f"backend-inventory-{group}" / "manifest.json"
        report = json.loads(path.read_text(encoding="utf-8"))
        if expected is None:
            expected = report["collected"]
        if report["collected"] != expected:
            raise ValueError("Backend runners collected different test inventories")
        required = {f: n for f, n in expected.items() if file_group(f) == group}
        if not required or report["ran"] != required:
            raise ValueError(f"Group {group} has missing or duplicate tests")
        count = sum(required.values())
        print(f"Group {group} ran {count} cases from {len(required)} files")
        total += count
    print(f"Verified all {total} selected cases across four groups")
    return total


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(required=True, dest="mode")
    runner = modes.add_parser("run")
    runner.add_argument("group", type=int, choices=GROUPS)
    runner.add_argument("output", type=Path)
    modes.add_parser("verify").add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.mode == "run":
        raise SystemExit(run(args.group, args.output))
    verify(args.directory)
