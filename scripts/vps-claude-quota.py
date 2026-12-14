"""Forced SSH command for reading the VPS user's Claude Code subscription quota."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


USAGE_COMMAND = "/usage"
EMPTY_PROMPT = re.compile(r'(?m)^[^\S\n]*\u276f(?:[^\S\n]+Try "[^"\n]+")?[^\S\n]*$')
USAGE_INPUT = re.compile(r"(?m)^[^\S\n]*\u276f[^\S\n]+/usage[^\S\n]*$")
USAGE_SELECTION = re.compile(r"(?m)^[^\S\n]*\u276f[^\S\n]+/usage[ \t]{2,}Show [^\n]*\bplan usage\b")
HOME_TRUST = "This is your home folder"
TRUST_DECLINE = re.compile(r"(?m)^[^\S\n]*\u276f[^\S\n]+No, exit[^\S\n]*$")
TRUST_ACCEPT = re.compile(r"(?m)^[^\S\n]*\u276f[^\S\n]+Yes, I trust this folder[^\S\n]*$")


def read_object(path):
    try:
        return as_object(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}


def as_object(value):
    return value if isinstance(value, dict) else {}


def read_usage_cache(home):
    settings = read_object(home / ".claude.json")
    account_id = as_object(settings.get("oauthAccount")).get("accountUuid")
    cache = as_object(settings.get("cachedUsageUtilization"))
    cache_account_id = cache.get("accountUuid")
    utilization = as_object(cache.get("utilization"))
    if utilization and not (cache_account_id and account_id and cache_account_id != account_id):
        return {
            "fetchedAtMs": cache.get("fetchedAtMs"),
            "utilization": {
                key: utilization[key]
                for key in ("five_hour", "seven_day", "seven_day_opus", "extra_usage", "limits")
                if key in utilization
            },
        }
    return {}


def read_metadata(home, cache=None):
    account = as_object(read_object(home / ".claude" / ".credentials.json").get("claudeAiOauth"))
    credentials_meta = {
        key: account[key]
        for key in ("subscriptionType", "rateLimitTier")
        if isinstance(account.get(key), str)
    }
    if cache is None:
        cache = read_usage_cache(home)
    return {
        "credentialsMeta": credentials_meta,
        "claudeJson": {"cachedUsageUtilization": cache} if cache else None,
    }


def active_sample(cache, after_ms):
    sampled_at = cache.get("fetchedAtMs")
    if type(sampled_at) is not int or sampled_at <= after_ms:
        return None
    utilization = as_object(cache.get("utilization"))
    windows = {}
    for key in ("five_hour", "seven_day"):
        percent = as_object(utilization.get(key)).get("utilization")
        if type(percent) in (float, int) and 0 <= percent <= 100:
            windows[key] = {"used": percent}
    if not windows:
        return None
    return {
        "activeRefreshExitCode": 0,
        "activeRefresh": {"state": "available", "sampled_at": sampled_at / 1000, "windows": windows},
    }


def submit_usage(tmux, deadline):
    state = "starting"
    while time.monotonic() < deadline:
        screen = tmux("capture-pane", "-p", "-t", "quota")
        if state in ("starting", "trust") and HOME_TRUST in screen:
            if TRUST_DECLINE.search(screen):
                tmux("send-keys", "-t", "quota", "Down")
                state = "trust"
            elif state == "trust" and TRUST_ACCEPT.search(screen):
                tmux("send-keys", "-t", "quota", "Enter")
                state = "starting"
        elif state == "starting" and EMPTY_PROMPT.search(screen):
            tmux("send-keys", "-t", "quota", "-l", USAGE_COMMAND)
            state = "usage"
        elif state == "usage" and USAGE_INPUT.search(screen) and USAGE_SELECTION.search(screen):
            submitted_at = time.time_ns() // 1_000_000
            tmux("send-keys", "-t", "quota", "Enter")
            return submitted_at
        time.sleep(0.15)
    return None


def query_usage(home):
    previous = read_usage_cache(home).get("fetchedAtMs")
    if type(previous) is not int:
        previous = 0
    deadline = time.monotonic() + 15
    error = "Claude Code did not refresh its /usage snapshot."
    try:
        with tempfile.TemporaryDirectory(prefix="tokentracker-claude-") as directory:
            base = ["/usr/bin/tmux", "-u", "-f", "/dev/null", "-S", str(Path(directory) / "pty.sock")]
            env = os.environ.copy()
            env.pop("TMUX", None)
            env["LC_ALL"] = "C.UTF-8"

            def tmux(*args, check=True):
                return subprocess.run(
                    [*base, *args], env=env, stdin=subprocess.DEVNULL, capture_output=True,
                    encoding="utf-8", errors="replace", timeout=2, check=check,
                ).stdout

            try:
                tmux("new-session", "-d", "-x", "120", "-y", "36", "-s", "quota", "-c", str(home),
                     str(home / ".local/bin/claude"), "--setting-sources", "",
                     "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}')
                submitted_at = submit_usage(tmux, min(deadline, time.monotonic() + 8))
                if submitted_at is None:
                    error = "Claude Code did not offer the /usage slash command."
                else:
                    # The CLI can first display its old cache while refreshing.
                    while time.monotonic() < deadline:
                        cache = read_usage_cache(home)
                        result = active_sample(cache, max(previous, submitted_at - 1))
                        if result:
                            return {**result, **read_metadata(home, cache)}
                        time.sleep(0.2)
            finally:
                tmux("kill-server", check=False)
    except (OSError, subprocess.SubprocessError):
        error = "Could not run Claude Code /usage in the VPS terminal."
    return {"activeRefreshError": error, **read_metadata(home)}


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
        print(json.dumps(query_usage(Path.home()), allow_nan=False))
    else:
        sys.exit("Unsupported quota SSH command.")
