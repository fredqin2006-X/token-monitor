"""Forced SSH command for reading Safe Code subscription quota as its user."""

import hashlib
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


def export_model_usage(home):
    root = home / ".claude" / "projects"
    files = {}
    for project in sorted(root.glob("*--config-safe-code-cloudcli-projects-*")):
        if project.is_symlink() or not project.is_dir():
            continue
        paths = list(project.glob("*.jsonl")) + list(project.glob("*/subagents/agent-*.jsonl"))
        for path in sorted(paths):
            if path.is_symlink() or any(p.is_symlink() for p in path.parents if p != root):
                continue
            key = hashlib.sha256(path.relative_to(root).as_posix().encode()).hexdigest()
            records = []
            with path.open(encoding="utf-8", errors="replace") as stream:
                for line in stream:
                    try:
                        entry = as_object(json.loads(line))
                    except ValueError:
                        continue
                    message = as_object(entry.get("message"))
                    usage = as_object(message.get("usage"))
                    model, timestamp = message.get("model"), entry.get("timestamp")
                    if not usage or not isinstance(model, str) or not isinstance(timestamp, str):
                        continue
                    counts = {key: count for key, count in usage.items()
                              if key in {"input_tokens", "output_tokens", "cache_read_input_tokens",
                                         "cache_creation_input_tokens"}
                              and type(count) is int and count >= 0}
                    if not any(counts.values()):
                        continue
                    details = {key: count for key, count in as_object(usage.get("output_tokens_details")).items()
                               if key in {"thinking_tokens", "reasoning_tokens"} and type(count) is int and count >= 0}
                    if details:
                        counts["output_tokens_details"] = details
                    record = {key: entry[key] for key in ("uuid", "requestId", "sessionId")
                              if isinstance(entry.get(key), str)}
                    record["timestamp"] = timestamp
                    record["message"] = {"model": model, "usage": counts}
                    if isinstance(message.get("id"), str):
                        record["message"]["id"] = message["id"]
                    records.append(record)
            if records:
                files[key] = records
    return {"files": files}


if __name__ == "__main__":
    command = os.environ.get("SSH_ORIGINAL_COMMAND")
    if command == "tokentracker-claude-model-usage":
        print(json.dumps(export_model_usage(Path.home()), allow_nan=False))
    elif command == "tokentracker-claude-usage":
        active = query_usage()
        print(json.dumps({**active, **read_metadata(Path.home())}, allow_nan=False))
    else:
        sys.exit("Unsupported quota SSH command.")
