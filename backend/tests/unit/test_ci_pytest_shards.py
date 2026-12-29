"""The four CI workers must partition the same pytest collection by whole file."""

from collections import Counter

import pytest

from scripts.ci.pytest_shards import file_group, partition, verify, write_inventory


def test_partition_is_stable_and_keeps_whole_files():
    nodes = [f"tests/test_{i}.py::test_case[{j}]" for i in range(64) for j in range(2)]
    assigned = []
    for group in range(1, 5):
        kept, other = partition(nodes, group)
        assert kept and other
        assert kept == partition(reversed(nodes), group)[0][::-1]
        assert all(file_group(node.split("::")[0]) == group for node in kept)
        assert Counter(kept + other) == Counter(nodes)
        assigned.extend(kept)
    assert Counter(assigned) == Counter(nodes)


@pytest.fixture
def inventories(tmp_path):
    nodes = [f"tests/test_{i}.py::test_a" for i in range(32)]
    for group in range(1, 5):
        target = tmp_path / f"backend-inventory-{group}"
        target.mkdir()
        kept, _ = partition(nodes, group)
        write_inventory(target / "manifest.json", nodes, kept, Counter(kept))
    return tmp_path


def test_all_groups_required(inventories):
    assert verify(inventories) == 32
    (inventories / "backend-inventory-4" / "manifest.json").unlink()
    with pytest.raises(FileNotFoundError):
        verify(inventories)


@pytest.mark.parametrize("fault", ["duplicate", "missing", "divergent"])
def test_aggregate_rejects_bad_inventory(inventories, fault):
    nodes = [f"tests/test_{i}.py::test_a" for i in range(32)]
    kept, other = partition(nodes, 2)
    if fault == "duplicate":
        kept.append(other[0])
    elif fault == "missing":
        kept.pop()
    else:
        nodes.append("tests/test_other.py::test_other")
    path = inventories / "backend-inventory-2" / "manifest.json"
    write_inventory(path, nodes, kept, Counter(kept))
    with pytest.raises(ValueError):
        verify(inventories)


def test_no_report_for_unexecuted_or_repeated_case(tmp_path):
    nodes = ["tests/test_a.py::test_case[1]", "tests/test_a.py::test_case[2]"]
    path = tmp_path / "manifest.json"
    with pytest.raises(ValueError):
        write_inventory(path, nodes, nodes, Counter({nodes[0]: 2}))
    assert not path.exists()
