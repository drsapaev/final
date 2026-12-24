"""Offline checks for the read-only Lab deployment ancestry guard."""

import importlib.util
from pathlib import Path
from unittest.mock import MagicMock

import pytest


@pytest.fixture(scope="module")
def smoke():
    root = Path(__file__).resolve().parents[3]
    path = root / "scripts/ops/lab_lineage_post_deploy_smoke.py"
    spec = importlib.util.spec_from_file_location("lab_lineage_smoke", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def versions(smoke, tmp_path, monkeypatch):
    monkeypatch.setattr(smoke, "BACKEND_DIR", tmp_path)
    root = tmp_path / "alembic" / "versions"
    root.mkdir(parents=True)

    def add(name, parents):
        (root / f"{name}.py").write_text(
            f"revision = {name!r}\ndown_revision = {parents}\n"
            "raise RuntimeError('must not import revisions')\n",
            encoding="utf-8",
        )

    add("base", "None")
    add(smoke.EXPECTED_LINEAGE_REVISION, "'base'")
    return add


def test_deployed_history_includes_lineage_after_multiline_merge(smoke):
    assert smoke._lineage_in_deployed_chain("0173_visit_completion_actor")


def test_shared_ancestor_and_multiline_literal(smoke, versions):
    versions("other", "'base'")
    versions("merged", "(\n 'other',\n '0070_lab_results_lineage',\n)")
    assert smoke._lineage_in_deployed_chain("merged")
    assert not smoke._lineage_in_deployed_chain("other")


def test_typed_metadata_and_comment_are_parsed_as_python(smoke, versions):
    root = smoke.BACKEND_DIR / "alembic" / "versions"
    (root / "typed.py").write_text(
        "revision: str = 'typed'\n"
        "down_revision: str = 'base'  # not '0070_lab_results_lineage'\n"
    )
    assert not smoke._lineage_in_deployed_chain("typed")


@pytest.mark.parametrize(
    "parents",
    [
        "('0070_lab_results_lineage', 'missing')",
        "('0070_lab_results_lineage', 'merged')",
        "select_parent('0070_lab_results_lineage')",
    ],
)
def test_broken_graph_cannot_pass_via_a_valid_sibling(smoke, versions, parents):
    versions("merged", parents)
    with pytest.raises(RuntimeError, match="LINEAGE SMOKE FAILED"):
        smoke._lineage_in_deployed_chain("merged")


@pytest.mark.parametrize(
    "metadata",
    [
        "revision = 'invalid'",
        "revision = 'invalid'\ndown_revision = ()",
        "revision = 'invalid'\ndown_revision = ('base', None)",
        "revision = 'invalid'\ndown_revision = None\ndown_revision = 'base'",
    ],
)
def test_invalid_metadata_fails_closed(smoke, tmp_path, metadata):
    path = tmp_path / "invalid.py"
    path.write_text(metadata, encoding="utf-8")
    with pytest.raises(RuntimeError, match="LINEAGE SMOKE FAILED"):
        smoke._revision_metadata(path)


def test_duplicate_revision_fails_closed(smoke, versions):
    root = smoke.BACKEND_DIR / "alembic" / "versions"
    (root / "duplicate.py").write_text("revision = 'base'\ndown_revision = None\n")
    with pytest.raises(RuntimeError, match="duplicate"):
        smoke._lineage_in_deployed_chain("base")


@pytest.mark.parametrize("heads", [[], ["0070_lab_results_lineage", "base"]])
def test_requires_exactly_one_deployed_version(smoke, heads):
    engine = MagicMock()
    result = engine.connect.return_value.__enter__.return_value.execute.return_value
    result.scalars.return_value.all.return_value = heads
    result.scalar.return_value = smoke.EXPECTED_LINEAGE_REVISION
    with pytest.raises(RuntimeError, match="exactly one"):
        smoke.check_migration_state(engine)


def test_single_deployed_version_with_lineage_passes(smoke, versions):
    engine = MagicMock()
    result = engine.connect.return_value.__enter__.return_value.execute.return_value
    result.scalars.return_value.all.return_value = [smoke.EXPECTED_LINEAGE_REVISION]
    smoke.check_migration_state(engine)
