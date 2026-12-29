"""Split pytest's normal selection across four runners, then prove full coverage."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from zlib import crc32

GROUPS = range(1, 5)


def file_group(path: str) -> int:
    # Fixed seed chosen using file timings from runs 52462041864 and 52467690777.
    # A new file never moves existing modules or splits their fixtures.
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
