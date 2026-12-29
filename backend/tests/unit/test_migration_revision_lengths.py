"""Keep Alembic revision IDs within the version table's default limit."""

import ast
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
VERSIONS_DIR = BACKEND_DIR / "alembic" / "versions"
ALEMBIC_VERSION_NUM_LIMIT = 32


def _revision_id(path: Path) -> str:
    module = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    assignments = []
    for node in module.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "revision"
            for target in node.targets
        ):
            assignments.append(node.value)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "revision":
                assignments.append(node.value)

    assert len(assignments) == 1, f"Expected one top-level revision in {path.name}"
    value = assignments[0]
    if not isinstance(value, ast.Constant) or not isinstance(value.value, str):
        raise AssertionError(f"Expected a string literal revision in {path.name}")
    return value.value


def test_revision_ids_fit_alembic_version_num_column() -> None:
    revision_ids = {
        path.name: _revision_id(path) for path in sorted(VERSIONS_DIR.glob("*.py"))
    }
    overlength = {
        filename: revision_id
        for filename, revision_id in revision_ids.items()
        if len(revision_id) > ALEMBIC_VERSION_NUM_LIMIT
    }

    assert not overlength, (
        "Alembic revision IDs must fit alembic_version.version_num "
        f"VARCHAR({ALEMBIC_VERSION_NUM_LIMIT}); overlength IDs: {overlength}"
    )
