"""Exercise the CI reporter independently of the application and its databases."""

import json
import os
import tempfile
import unittest
from pathlib import Path

from coverage import CoverageData

from scripts.ci.coverage_report import build_report


class ReportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        Path("app").mkdir()
        Path("app/example.py").write_text("a = 1\nb = 2\nc = 3\n", encoding="utf-8")
        Path("app/unused.py").write_text("d = 4\n", encoding="utf-8")
        for group in range(1, 5):
            root = Path(f"inputs/backend-coverage-data-{group}")
            root.mkdir(parents=True)
            self.record(root / "suite", 1)
        self.extra = Path("inputs/backend-coverage-data-3")
        self.record(self.extra / "gate-d", 2)
        self.record(self.extra / "smoke", 3)

    @staticmethod
    def record(path, *lines):
        data = CoverageData(basename=path)
        data.add_lines({str(Path("app/example.py")): lines})
        data.write()

    def test_union_counts_overlap_once_and_includes_unimported_code(self):
        build_report(Path("inputs"), Path("out"))
        report = json.loads(Path("out/coverage.json").read_text(encoding="utf-8"))
        self.assertEqual(report["totals"]["covered_lines"], 3)
        self.assertEqual(report["totals"]["num_statements"], 4)
        self.assertTrue(Path("out/htmlcov/index.html").is_file())

    def test_missing_group_or_phase_cannot_publish(self):
        for path in (
            Path("inputs/backend-coverage-data-4/suite"),
            self.extra / "smoke",
        ):
            with self.subTest(path=path):
                path.unlink()
                with self.assertRaises(FileNotFoundError):
                    build_report(Path("inputs"), Path("out"))
                self.assertFalse(Path("out").exists())
                self.record(path, 1)

    def test_empty_measurement_cannot_publish(self):
        path = self.extra / "gate-d"
        path.unlink()
        self.record(path)
        with self.assertRaises(ValueError):
            build_report(Path("inputs"), Path("out"))
        self.assertFalse(Path("out").exists())
