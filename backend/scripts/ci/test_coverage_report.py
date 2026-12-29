"""Exercise the CI reporter independently of the application and its databases."""

import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from coverage import Coverage, CoverageData

from scripts.ci.coverage_report import CONFIG, build_report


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

    def test_worker_records_nested_app_files_without_scanning_unused_files(self):
        nested = Path("app/services/feature.py")
        nested.parent.mkdir()
        nested.write_text("value = 1\n", encoding="utf-8")
        outside = Path("other.py")
        outside.write_text("value = 2\n", encoding="utf-8")
        worker = Coverage(config_file=str(CONFIG), data_file=None)
        with worker.collect():
            for path in (nested, outside):
                runpy.run_path(str(path.resolve()))
        self.assertEqual(worker.get_data().measured_files(), {str(nested)})

    def test_union_counts_overlap_once_and_includes_unimported_code(self):
        build_report(Path("inputs"), Path("out"))
        report = json.loads(Path("out/coverage.json").read_text(encoding="utf-8"))
        self.assertEqual(report["totals"]["covered_lines"], 3)
        self.assertEqual(report["totals"]["num_statements"], 4)
        self.assertTrue(Path("out/htmlcov/index.html").is_file())
        html = Path("out/htmlcov/index.html").read_text(encoding="utf-8")
        self.assertIn("75.00%", html)

    def test_inconsistent_renderers_cannot_publish(self):
        with patch.object(Coverage, "html_report", return_value=100.0):
            with self.assertRaisesRegex(ValueError, "coverage disagree"):
                build_report(Path("inputs"), Path("out"))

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
