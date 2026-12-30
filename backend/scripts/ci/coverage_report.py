"""Produce one backend line-coverage report from every required CI phase."""

import argparse
import json
import os
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context
from pathlib import Path

from coverage import Coverage, CoverageData

from scripts.ci.pytest_shards import GROUPS

CONFIG = Path(__file__).resolve().with_name("coverage.ini")


def _write_json(snapshot: bytes, sources: list[str], metrics: Path) -> float:
    report = Coverage(config_file=str(CONFIG), data_file=None)
    report.get_data().loads(snapshot)
    return report.json_report(morfs=sources, outfile=str(metrics))


def build_report(inputs: Path, output: Path) -> str:
    report = Coverage(config_file=str(CONFIG), data_file=None)
    combined = report.get_data()
    for group in GROUPS:
        phases = ("suite", "gate-d", "smoke") if group == 3 else ("suite",)
        for phase in phases:
            path = inputs / f"backend-coverage-data-{group}" / phase
            if not path.is_file():
                raise FileNotFoundError(path)
            data = CoverageData(basename=path, read_only=True)
            data.read()
            if not any(data.lines(name) for name in data.measured_files()):
                raise ValueError(f"No executed lines in group {group} ({phase})")
            combined.update(data)

    output.mkdir(parents=True, exist_ok=True)
    metrics = output / "coverage.json"
    # The denominator must not depend on which modules pytest imported.
    sources = sorted(str(path) for path in Path("app").rglob("*.py"))
    # Isolate the CPU-bound renderers. Share only the validated line data,
    # never a live coverage database connection or a previous run's output.
    with ProcessPoolExecutor(max_workers=1, mp_context=get_context("spawn")) as pool:
        result = pool.submit(_write_json, combined.dumps(), sources, metrics)
        html_percent = report.html_report(
            morfs=sources, directory=str(output / "htmlcov")
        )
        if result.result() != html_percent:
            raise ValueError("Backend HTML and JSON coverage disagree")
    totals = json.loads(metrics.read_text(encoding="utf-8"))["totals"]
    if not totals["covered_lines"]:
        raise ValueError("No backend statements covered")
    return (
        f"Backend app line coverage: {totals['percent_covered_display']}% "
        f"({totals['covered_lines']} of {totals['num_statements']} statements)"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    summary = build_report(args.inputs, args.output)
    print(summary)
    if step_summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(step_summary, "a", encoding="utf-8") as stream:
            print(summary, file=stream)
