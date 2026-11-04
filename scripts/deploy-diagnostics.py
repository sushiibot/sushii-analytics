#!/usr/bin/env python3
"""Print deployment diagnostics without requiring Grafana credentials in CI."""
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import urllib.parse


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", path], text=True))


def grafana_url(query, start, end):
    pane = {"datasource": "loki", "queries": [{"refId": "A", "datasource": {"uid": "loki"}, "expr": query}],
            "range": {"from": str(start), "to": str(end)}}
    return "https://grafana.infra.sushii.bot/explore?schemaVersion=1&panes=" + urllib.parse.quote(json.dumps({"a": pane}, separators=(",", ":")))


def report(run, jobs, statuses, now):
    start = int(dt.datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")).timestamp() * 1000) - 60000
    end = int(now.timestamp() * 1000) + 60000
    context = f"release/production/{run['id']}/{run['run_attempt']}"
    lines = ["## Deployment failure diagnostics", "",
             f"Source run: {run['html_url']}",
             f"Run attempt: {run['run_attempt']}",
             "Approved releases require a fresh push run; rerunning an existing run cannot pass approval preflight.", ""]
    for job in jobs:
        if job.get("conclusion") in ("failure", "timed_out", "cancelled"):
            lines.append(f"Failed job: {job['html_url']}")
    status = next((s for s in statuses if s.get("context") == context and
                   (s.get("creator") or {}).get("id") == 342252709), None)
    if status:
        url = status.get("target_url", "")
        if url.startswith("https://github.com/sushiibot/"):
            lines.append(f"Release validation / host receipt details: {url}")
    else:
        lines.append("No authenticated release status for this attempt; inspect the failed CI jobs above.")
    lines += ["", "Grafana deployment logs: " + grafana_url(
        '{service_name="sushii-pull"} | host_name="apps" | deploy_service="private-bots/sushii-analytics"', start, end),
        "Grafana application logs: " + grafana_url('{service_name="sushii-analytics"}', start, end),
        "", "Links use this run's time window. If validation failed before deployment, there may be no host logs; the importer CI log is the primary evidence."]
    return "\n".join(lines) + "\n"


def main():
    repo, run_id = os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_RUN_ID"]
    now = dt.datetime.now(dt.timezone.utc)
    run = {"id": int(run_id), "run_attempt": int(os.environ.get("GITHUB_RUN_ATTEMPT", "1")),
           "created_at": (now - dt.timedelta(hours=1)).isoformat(),
           "html_url": f"https://github.com/{repo}/actions/runs/{run_id}"}
    jobs, statuses, warnings = [], [], []
    try:
        run = api(f"repos/{repo}/actions/runs/{run_id}")
    except (subprocess.SubprocessError, ValueError, OSError):
        warnings.append("Run metadata unavailable; Grafana links use the last hour.")
    try:
        for page in range(1, 11):
            rows = api(f"repos/{repo}/actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100&page={page}")["jobs"]
            jobs.extend(rows)
            if len(rows) < 100:
                break
    except (subprocess.SubprocessError, ValueError, OSError, KeyError):
        warnings.append("Job details unavailable; inspect the source run.")
    try:
        statuses = api(f"repos/{repo}/commits/{run['head_sha']}/statuses?per_page=100")
    except (subprocess.SubprocessError, ValueError, OSError, KeyError):
        warnings.append("Release status unavailable; inspect the importer workflow.")
    output = report(run, jobs, statuses, now) + "\n".join(warnings) + "\n"
    print(output)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
            summary.write(output)


if __name__ == "__main__":
    main()
