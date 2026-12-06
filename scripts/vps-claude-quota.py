"""Forced SSH command for reading Safe Code subscription quota as its user."""

import json
import os
from pathlib import Path
import subprocess
import sys


USAGE_SCRIPT = "/opt/safe-code/desktop-api/claude_usage.py"


def read_object(path):
    try:
        return as_object(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}


def as_object(value):
    return value if isinstance(value, dict) else {}


def read_metadata(home):
    account = as_object(read_object(home / ".claude" / ".credentials.json").get("claudeAiOauth"))
    credentials_meta = {
        key: account[key]
        for key in ("subscriptionType", "rateLimitTier")
        if isinstance(account.get(key), str)
    }
    settings = read_object(home / ".claude.json")
    account_id = as_object(settings.get("oauthAccount")).get("accountUuid")
    cache = as_object(settings.get("cachedUsageUtilization"))
    cache_account_id = cache.get("accountUuid")
    utilization = as_object(cache.get("utilization"))
    primary = None
    if utilization and not (cache_account_id and account_id and cache_account_id != account_id):
        primary = {"cachedUsageUtilization": {
            "fetchedAtMs": cache.get("fetchedAtMs"),
            "utilization": {
                key: utilization[key]
                for key in ("five_hour", "seven_day", "seven_day_opus", "extra_usage", "limits")
                if key in utilization
            },
        }}
    snapshot = read_object(home / ".local/state/safe-code-desktop-api/subscription-snapshot.json")
    return {
        "credentialsMeta": credentials_meta,
        "claudeJson": primary,
        "snapshotJson": {key: snapshot.get(key) for key in ("state", "sampled_at", "windows")},
    }


def query_usage():
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-B", USAGE_SCRIPT],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=15,
            check=False,
        )
        if result.returncode == 0:
            return {
                "activeRefreshExitCode": 0,
                "activeRefresh": as_object(json.loads(result.stdout)),
            }
    except subprocess.TimeoutExpired:
        return {"activeRefreshError": "Timed out waiting for Safe Code usage script."}
    except (OSError, ValueError):
        pass
    return {"activeRefreshError": "Safe Code usage script failed."}


if __name__ == "__main__":
    if os.environ.get("SSH_ORIGINAL_COMMAND") != "tokentracker-claude-usage":
        sys.exit("Unsupported quota SSH command.")
    active = query_usage()
    print(json.dumps({**active, **read_metadata(Path.home())}, allow_nan=False))
