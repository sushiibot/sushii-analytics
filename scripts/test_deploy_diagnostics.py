import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

spec = importlib.util.spec_from_file_location("diagnostics", Path(__file__).with_name("deploy-diagnostics.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class DiagnosticsTests(unittest.TestCase):
    def test_links_have_run_window_and_correct_query(self):
        run = {"id": 42, "run_attempt": 1, "created_at": "2026-11-04T16:00:00Z", "html_url": "https://github.com/source"}
        statuses = [{"context": "release/production/42/1", "creator": {"id": 342252709},
                     "target_url": "https://github.com/sushiibot/sushii-ansible/actions/runs/123"}]
        result = d.report(run, [{"conclusion": "failure", "html_url": "https://github.com/failed-job"}], statuses,
                          dt.datetime(2026, 11, 4, 17, tzinfo=dt.timezone.utc))
        self.assertIn("https://github.com/failed-job", result)
        self.assertIn(statuses[0]["target_url"], result)
        url = next(line.split(": ", 1)[1] for line in result.splitlines() if line.startswith("Grafana deployment logs:"))
        pane = json.loads(parse_qs(urlsplit(url).query)["panes"][0])["a"]
        self.assertEqual(pane["datasource"], "loki")
        self.assertIn('deploy_service="private-bots/sushii-analytics"', pane["queries"][0]["expr"])
        self.assertEqual(int(pane["range"]["to"]) - int(pane["range"]["from"]), 3720000)

    def test_api_failure_still_prints_links_and_summary(self):
        with tempfile.TemporaryDirectory() as temp:
            summary = str(Path(temp) / "summary")
            with patch.dict(os.environ, {"GITHUB_REPOSITORY": "sushiibot/sushii-analytics", "GITHUB_RUN_ID": "42",
                                         "GITHUB_RUN_ATTEMPT": "2", "GITHUB_STEP_SUMMARY": summary}), \
                    patch.object(d, "api", side_effect=OSError("private")), contextlib.redirect_stdout(io.StringIO()) as out:
                d.main()
            self.assertIn("Grafana deployment logs:", out.getvalue())
            self.assertIn("fresh push", out.getvalue())
            self.assertNotIn("private", out.getvalue().replace("private-bots", ""))
            self.assertEqual(Path(summary).read_text(), out.getvalue().rstrip("\n") + "\n")


if __name__ == "__main__":
    unittest.main()
