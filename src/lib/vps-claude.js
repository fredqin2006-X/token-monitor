"use strict";

// Read quota snapshots from Claude Code running on a remote VPS.
//
// Security and upstream-safety invariants:
//   - Passive mode and transcript syncing only use SFTP. Active refreshes
//     invoke Safe Code's quota-only helper on the VPS.
//   - Credentials stay in a local 0600 file (`vps-claude.json`), are never
//     passed on CLI arguments or environment variables (only stdin JSON to
//     Python), and are redacted from any error string.
//   - Only non-secret subscription metadata (`subscriptionType`,
//     `rateLimitTier`) is extracted from `.claude/.credentials.json`; OAuth
//     tokens are discarded inside Python before stdout.

const cp = require("node:child_process");
const crypto = require("node:crypto");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { writeFileAtomic } = require("./fs");
const { parseTimeMs, readCacheJson, writeCacheJsonAtomic } = require("./limits-cache");
const { resolveProviderKeyDir } = require("./provider-api-key-store");

const VPS_CLAUDE_CONFIG_FILE = "vps-claude.json";
const VPS_CLAUDE_LIMITS_CACHE_FILE = "claude-vps-usage-limits-cache.json";
const VPS_CLAUDE_MIRROR_STATE_FILE = "vps-claude-mirror-state.json";
const DEFAULT_MIRROR_SUBDIR = "vps-claude-mirror";
const DEFAULT_SYNC_INTERVAL_MS = 60_000;
const DEFAULT_LIMITS_FRESH_TTL_MS = 60_000;
const DEFAULT_REFRESH_MODE = "passive";
const DEFAULT_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;
const DEFAULT_ERROR_COOLDOWN_MS = 3 * 60 * 1000;
const RATE_LIMIT_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_SCRIPT_PATH = "/opt/safe-code/desktop-api/claude_usage.py";
const DEFAULT_REFRESH_USER = "workspace";
const OPENSSH_USAGE_MODE = "openssh-usage";
const DEFAULT_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_SNAPSHOT_AGE_MS = 10 * 60 * 1000;
const ACTIVE_PRIMARY_SYNC_SLOP_MS = 15_000;

const inFlightLimitsByKey = new Map();

const PYTHON_SFTP_COMMON = String.raw`
def read_json_sftp(sftp, remote_path):
    try:
        with sftp.open(remote_path, "rb") as fh:
            raw = fh.read().decode("utf-8", errors="replace")
        return json.loads(raw)
    except IOError:
        return None
    except ValueError:
        return None


def read_limits(sftp, remote_home):
    claude_raw = read_json_sftp(sftp, posixpath.join(remote_home, ".claude.json"))
    creds_raw = read_json_sftp(sftp, posixpath.join(remote_home, ".claude", ".credentials.json"))
    snapshot_raw = read_json_sftp(
        sftp,
        posixpath.join(remote_home, ".local", "state", "safe-code-desktop-api", "subscription-snapshot.json"),
    )

    claude_json = None
    if isinstance(claude_raw, dict):
        cached = claude_raw.get("cachedUsageUtilization")
        oauth_acc = claude_raw.get("oauthAccount")
        oauth_uuid = oauth_acc.get("accountUuid") if isinstance(oauth_acc, dict) else None
        claude_json = {
            "cachedUsageUtilization": cached if isinstance(cached, dict) else None,
            "oauthAccountUuid": oauth_uuid if isinstance(oauth_uuid, str) else None,
        }

    credentials_meta = None
    if isinstance(creds_raw, dict):
        oauth = creds_raw.get("claudeAiOauth")
        if isinstance(oauth, dict):
            sub_type = oauth.get("subscriptionType")
            rate_tier = oauth.get("rateLimitTier")
            credentials_meta = {
                "subscriptionType": sub_type if isinstance(sub_type, str) else None,
                "rateLimitTier": rate_tier if isinstance(rate_tier, str) else None,
            }

    snapshot_json = snapshot_raw if isinstance(snapshot_raw, dict) else None
    return {
        "ok": True,
        "claudeJson": claude_json,
        "credentialsMeta": credentials_meta,
        "snapshotJson": snapshot_json,
    }
`.trim();

const PYTHON_SFTP_HELPER = String.raw`
import hashlib
import json
import os
import posixpath
import re
import stat
import sys
import time

import paramiko


${PYTHON_SFTP_COMMON}


def shorten_remote_project_dir(remote_dir_name):
    raw = str(remote_dir_name or "")
    hash12 = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
    slug = re.sub(r"^(?:-home-workspace-?|-root-?)", "", raw)
    slug = re.sub(r"[a-f0-9]{32,}", "", slug, flags=re.IGNORECASE)
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", slug)
    slug = re.sub(r"-+", "-", slug).strip("-")
    slug = slug[-32:].lstrip("-")
    return f"vps-{slug or 'project'}-{hash12}"


SKIP_PROJECT_SUBDIRS = {"memory", "tool-results", "attachments", ".git", "node_modules"}


def walk_sftp_jsonl(sftp, root_dir, rel_parts, out, errors):
    depth = len(rel_parts)
    if depth > 3:
        return
    try:
        entries = sftp.listdir_attr(root_dir)
    except IOError as exc:
        if rel_parts:
            errors.append(f"{'/'.join(rel_parts)}: {exc}")
        return
    for attr in entries:
        name = attr.filename
        if not name or name in (".", ".."):
            continue
        mode = attr.st_mode or 0
        if stat.S_ISLNK(mode):
            continue
        full_remote = posixpath.join(root_dir, name)
        next_parts = rel_parts + [name]
        if stat.S_ISDIR(mode):
            if depth == 0:
                walk_sftp_jsonl(sftp, full_remote, next_parts, out, errors)
            elif depth == 1:
                if name not in SKIP_PROJECT_SUBDIRS:
                    walk_sftp_jsonl(sftp, full_remote, next_parts, out, errors)
            elif depth == 2 and name == "subagents":
                walk_sftp_jsonl(sftp, full_remote, next_parts, out, errors)
        elif stat.S_ISREG(mode) and name.endswith(".jsonl") and len(next_parts) >= 2:
            out.append(("/".join(next_parts), full_remote, attr))


def sync_transcripts(sftp, remote_home, mirror_projects_dir, existing_files, soft_budget_sec=0.0):
    remote_projects = posixpath.join(remote_home, ".claude", "projects")
    discovered = []
    errors = []
    try:
        sftp.stat(remote_projects)
    except IOError:
        return {"ok": True, "scanned": 0, "downloaded": 0, "unchanged": 0, "partial": False, "files": {}, "errors": []}

    walk_sftp_jsonl(sftp, remote_projects, [], discovered, errors)
    os.makedirs(mirror_projects_dir, exist_ok=True)
    downloaded = 0
    unchanged = 0
    partial = False
    updated_files = {}
    deadline = (time.monotonic() + float(soft_budget_sec)) if soft_budget_sec and float(soft_budget_sec) > 0 else None

    for remote_rel, remote_full, attr in discovered:
        parts = remote_rel.split("/")
        short_dir = shorten_remote_project_dir(parts[0])
        local_rel_parts = [short_dir] + parts[1:]
        local_rel = "/".join(local_rel_parts)
        local_path = os.path.join(mirror_projects_dir, *local_rel_parts)
        size = int(attr.st_size or 0)
        mtime = int(attr.st_mtime or 0)

        prev = existing_files.get(remote_rel) if isinstance(existing_files, dict) else None
        if (
            isinstance(prev, dict)
            and prev.get("localRelPath") == local_rel
            and prev.get("size") == size
            and prev.get("mtime") == mtime
            and os.path.isfile(local_path)
            and os.path.getsize(local_path) == size
        ):
            unchanged += 1
            updated_files[remote_rel] = {"localRelPath": local_rel, "size": size, "mtime": mtime}
            continue

        if deadline is not None and time.monotonic() >= deadline:
            partial = True
            break

        os.makedirs(os.path.dirname(local_path), exist_ok=True)
        tmp_path = f"{local_path}.tmp.{os.getpid()}"
        try:
            with sftp.open(remote_full, "rb") as src, open(tmp_path, "wb") as dst:
                if size > 0:
                    src.prefetch(size)
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    dst.write(chunk)
            os.replace(tmp_path, local_path)
            downloaded += 1
            updated_files[remote_rel] = {"localRelPath": local_rel, "size": size, "mtime": mtime}
        except Exception as exc:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except OSError:
                pass
            errors.append(f"{remote_rel}: {exc}")

    return {
        "ok": True,
        "scanned": len(discovered),
        "downloaded": downloaded,
        "unchanged": unchanged,
        "partial": partial,
        "files": updated_files,
        "errors": errors,
    }


def main():
    payload = json.load(sys.stdin)
    known_hosts_path = payload.get("knownHostsPath")
    if not known_hosts_path or not os.path.isfile(known_hosts_path):
        raise RuntimeError(f"SSH known_hosts file not found: {known_hosts_path}")

    connect_timeout = max(2.0, float(payload.get("connectTimeoutSec") or 10.0))
    client = paramiko.SSHClient()
    client.load_host_keys(known_hosts_path)
    client.set_missing_host_key_policy(paramiko.RejectPolicy())

    try:
        client.connect(
            hostname=payload["host"],
            port=int(payload.get("port") or 22),
            username=payload["username"],
            password=payload["password"],
            look_for_keys=False,
            allow_agent=False,
            compress=True,
            timeout=connect_timeout,
            banner_timeout=connect_timeout,
            auth_timeout=connect_timeout,
        )
        sftp = client.open_sftp()
        try:
            action = payload.get("action")
            remote_home = str(payload.get("remoteHome") or "/home/workspace").rstrip("/") or "/"
            if action == "read_limits":
                result = read_limits(sftp, remote_home)
            elif action == "sync_transcripts":
                result = sync_transcripts(
                    sftp,
                    remote_home,
                    payload["mirrorProjectsDir"],
                    payload.get("existingFiles") or {},
                    payload.get("softBudgetSec") or 0.0,
                )
            else:
                raise RuntimeError(f"Unknown action: {action}")
        finally:
            sftp.close()
    finally:
        client.close()

    sys.stdout.write(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(str(exc))
        sys.exit(1)
`.trim();

const PYTHON_SAFE_CODE_REFRESH_HELPER = String.raw`
import json
import os
import posixpath
import re
import shlex
import socket
import sys
import time

import paramiko


${PYTHON_SFTP_COMMON}


def parse_last_json_object(stdout_text):
    for line in reversed((stdout_text or "").splitlines()):
        stripped = line.strip()
        if not stripped or not stripped.startswith("{"):
            continue
        try:
            parsed = json.loads(stripped)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


def main():
    payload = json.load(sys.stdin)
    known_hosts_path = payload.get("knownHostsPath")
    if not known_hosts_path or not os.path.isfile(known_hosts_path):
        raise RuntimeError(f"SSH known_hosts file not found: {known_hosts_path}")

    remote_home = str(payload.get("remoteHome") or "/home/workspace").rstrip("/") or "/"
    refresh_user = str(payload.get("refreshUser") or "workspace").strip()
    script_path = str(payload.get("refreshScriptPath") or "/opt/safe-code/desktop-api/claude_usage.py").strip()
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*", refresh_user):
        raise RuntimeError("Invalid refreshUser")
    if not script_path or ".." in script_path or not re.fullmatch(r"/[A-Za-z0-9._/-]+", script_path):
        raise RuntimeError("Invalid refreshScriptPath")

    connect_timeout = max(2.0, float(payload.get("connectTimeoutSec") or 10.0))
    refresh_timeout = max(5.0, float(payload.get("refreshTimeoutSec") or 16.0))

    client = paramiko.SSHClient()
    client.load_host_keys(known_hosts_path)
    client.set_missing_host_key_policy(paramiko.RejectPolicy())

    try:
        client.connect(
            hostname=payload["host"],
            port=int(payload.get("port") or 22),
            username=payload["username"],
            password=payload["password"],
            look_for_keys=False,
            allow_agent=False,
            compress=True,
            timeout=connect_timeout,
            banner_timeout=connect_timeout,
            auth_timeout=connect_timeout,
        )

        cmd = (
            f"runuser -u {shlex.quote(refresh_user)} -- "
            f"env HOME={shlex.quote(remote_home)} "
            f"/usr/bin/python3 -B {shlex.quote(script_path)}"
        )

        active_refresh = None
        exit_code = None
        active_error = None
        try:
            stdin, stdout, stderr = client.exec_command(cmd, timeout=refresh_timeout)
            try:
                stdin.close()
            except Exception:
                pass
            chan = stdout.channel
            deadline = time.monotonic() + refresh_timeout
            out_chunks = []
            err_chunks = []
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Timed out waiting for Safe Code usage script")
                if chan.recv_ready():
                    out_chunks.append(chan.recv(65536))
                    continue
                if chan.recv_stderr_ready():
                    err_chunks.append(chan.recv_stderr(65536))
                    continue
                if chan.exit_status_ready():
                    while chan.recv_ready():
                        out_chunks.append(chan.recv(65536))
                    while chan.recv_stderr_ready():
                        err_chunks.append(chan.recv_stderr(65536))
                    break
                time.sleep(min(0.05, remaining))
            exit_code = chan.recv_exit_status()
            out_text = b"".join(out_chunks).decode("utf-8", errors="replace")
            err_text = b"".join(err_chunks).decode("utf-8", errors="replace").strip()
            active_refresh = parse_last_json_object(out_text)
            if active_refresh is None:
                active_error = err_text or f"Safe Code usage script returned non-JSON output (exit {exit_code})"
        except (TimeoutError, socket.timeout) as exc:
            active_error = str(exc) or "Timed out waiting for Safe Code usage script"
        except Exception as exc:
            active_error = str(exc)

        sftp = client.open_sftp()
        try:
            passive = read_limits(sftp, remote_home)
        finally:
            sftp.close()

        result = {
            "ok": True,
            "activeRefresh": active_refresh,
            "activeRefreshExitCode": exit_code,
            "activeRefreshError": active_error,
            "claudeJson": passive.get("claudeJson"),
            "credentialsMeta": passive.get("credentialsMeta"),
            "snapshotJson": passive.get("snapshotJson"),
        }
    finally:
        client.close()

    sys.stdout.write(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(str(exc))
        sys.exit(1)
`.trim();

function clampPercent(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, num));
}

// Model-scoped weekly windows (e.g. Fable) arrive only in the newer generic `limits`
// array (`kind: "weekly_scoped"` + `scope.model.display_name`) — legacy top-level
// fields stay null for them. Shared by both local Claude OAuth limits and VPS reads.
function extractClaudeScopedWeekly(body) {
  if (!Array.isArray(body?.limits)) return null;
  const out = [];
  for (const entry of body.limits) {
    if (!entry || typeof entry !== "object" || entry.kind !== "weekly_scoped") continue;
    const model = entry.scope?.model;
    const label = typeof model?.display_name === "string" && model.display_name.trim()
      ? model.display_name.trim()
      : typeof model?.id === "string" && model.id.trim() ? model.id.trim() : null;
    if (!label) continue;
    if (body.seven_day_opus && label.toLowerCase() === "opus") continue;
    const utilization = Number(entry.percent);
    if (!Number.isFinite(utilization)) continue;
    out.push({
      label,
      utilization,
      resets_at: typeof entry.resets_at === "string" ? entry.resets_at : null,
    });
  }
  return out.length > 0 ? out : null;
}

/** Map an /api/oauth/usage body (live, or Claude Code's cached copy) onto the limits shape. */
function mapClaudeUsageBody(body) {
  return {
    five_hour: body?.five_hour ?? null,
    seven_day: body?.seven_day ?? null,
    seven_day_opus: body?.seven_day_opus ?? null,
    weekly_scoped: extractClaudeScopedWeekly(body),
    extra_usage: body?.extra_usage ?? null,
  };
}

function hasAnyClaudeWindow(limits) {
  return Boolean(
    limits?.five_hour
    || limits?.seven_day
    || limits?.seven_day_opus
    || (Array.isArray(limits?.weekly_scoped) && limits.weekly_scoped.length > 0),
  );
}

function resolveVpsTrackerDir({ trackerDir, home } = {}) {
  return resolveProviderKeyDir({ trackerDir, home })
    || path.join(home || os.homedir(), ".tokentracker", "tracker");
}

function resolveVpsClaudeConfigPath({ trackerDir, home, env } = {}) {
  const effectiveEnv = env === undefined ? process.env : env;
  const override = effectiveEnv && typeof effectiveEnv.TOKENTRACKER_VPS_CLAUDE_CONFIG === "string"
    ? effectiveEnv.TOKENTRACKER_VPS_CLAUDE_CONFIG.trim()
    : "";
  if (override) return override;
  const dir = resolveVpsTrackerDir({ trackerDir, home });
  return path.join(dir, VPS_CLAUDE_CONFIG_FILE);
}

function sanitizeSecretText(text, secret) {
  const message = String(text || "");
  if (!secret || typeof secret !== "string") return message;
  return message.split(secret).join("[REDACTED]");
}

function normalizeRemoteHome(value) {
  if (typeof value !== "string" || !value.trim()) return "/home/workspace";
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed || "/";
}

function readOpenSshUsageConfig(raw, baseDir, knownHostsPath) {
  const host = typeof raw?.host === "string" ? raw.host.trim() : "";
  const username = typeof raw?.username === "string" ? raw.username.trim() : "";
  const identityFile = typeof raw?.identityFile === "string" ? raw.identityFile.trim() : "";
  const knownHosts = typeof raw?.knownHostsPath === "string" ? raw.knownHostsPath.trim() : knownHostsPath;
  const port = Number(raw?.port ?? 22);
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || !/^[a-z_][a-z0-9_-]*$/.test(username)
      || !identityFile || !knownHosts || /["\r\n]/.test(knownHosts)
      || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return {
    host,
    port,
    username,
    identityFile: path.resolve(baseDir, identityFile),
    knownHostsPath: path.resolve(baseDir, knownHosts),
    syncModelUsage: raw.syncModelUsage === true,
  };
}

function readVpsClaudeConfig({ trackerDir, home, env } = {}) {
  const configPath = resolveVpsClaudeConfigPath({ trackerDir, home, env });
  let parsed;
  try {
    parsed = JSON.parse(fssync.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.enabled === false) return null;

  const host = typeof parsed.host === "string" ? parsed.host.trim() : "";
  const username = typeof parsed.username === "string" ? parsed.username.trim() : "";
  const password = typeof parsed.password === "string" ? parsed.password : "";
  const legacyConfigured = Boolean(host && username && password);

  const parsedPort = Number(parsed.port);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22;
  const baseTrackerDir = resolveVpsTrackerDir({ trackerDir, home });
  const effectiveEnv = env === undefined ? process.env : env;
  const mirrorDir = typeof parsed.mirrorDir === "string" && parsed.mirrorDir.trim()
    ? path.resolve(parsed.mirrorDir.trim())
    : path.join(baseTrackerDir, DEFAULT_MIRROR_SUBDIR);
  const parsedSyncInterval = Number(parsed.syncIntervalMs);
  const syncIntervalMs = Number.isFinite(parsedSyncInterval) && parsedSyncInterval > 0
    ? Math.floor(parsedSyncInterval)
    : DEFAULT_SYNC_INTERVAL_MS;
  const knownHostsPath = typeof parsed.knownHostsPath === "string" && parsed.knownHostsPath.trim()
    ? parsed.knownHostsPath.trim()
    : path.join(home || os.homedir(), ".ssh", "known_hosts");
  const sshUsage = readOpenSshUsageConfig(parsed.sshUsage, path.dirname(configPath), knownHostsPath);
  const sshUsageInvalid = Object.hasOwn(parsed, "sshUsage") && !sshUsage;
  if (!legacyConfigured && !sshUsage && !sshUsageInvalid) return null;
  const envPython = effectiveEnv && typeof effectiveEnv.TOKENTRACKER_PYTHON === "string"
    ? effectiveEnv.TOKENTRACKER_PYTHON.trim()
    : "";
  const pythonPath = typeof parsed.pythonPath === "string" && parsed.pythonPath.trim()
    ? parsed.pythonPath.trim()
    : envPython || "python";

  const refreshMode = parsed.refreshMode === "safe-code-usage" ? "safe-code-usage" : DEFAULT_REFRESH_MODE;
  const parsedRefreshCooldown = Number(parsed.refreshCooldownMs);
  const refreshCooldownMs = Number.isFinite(parsedRefreshCooldown) && parsedRefreshCooldown > 0
    ? Math.floor(parsedRefreshCooldown)
    : DEFAULT_REFRESH_COOLDOWN_MS;
  const rawScript = typeof parsed.refreshScriptPath === "string" ? parsed.refreshScriptPath.trim() : "";
  const refreshScriptPath = rawScript && !rawScript.includes("..") && /^\/[A-Za-z0-9._/-]+$/.test(rawScript)
    ? rawScript
    : DEFAULT_REFRESH_SCRIPT_PATH;
  const rawUser = typeof parsed.refreshUser === "string" ? parsed.refreshUser.trim() : "";
  const refreshUser = rawUser && /^[a-z_][a-z0-9_-]*$/.test(rawUser)
    ? rawUser
    : DEFAULT_REFRESH_USER;

  return {
    enabled: true,
    host,
    port,
    username,
    password,
    remoteHome: normalizeRemoteHome(parsed.remoteHome),
    mirrorDir,
    syncTranscripts: Boolean(legacyConfigured || sshUsage?.syncModelUsage) && parsed.syncTranscripts !== false,
    syncIntervalMs,
    knownHostsPath,
    pythonPath,
    refreshMode,
    refreshCooldownMs,
    refreshScriptPath,
    refreshUser,
    sshUsage,
    sshUsageInvalid,
    label: typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : null,
  };
}

// Deterministic project directory shortening so mirrored `<sessionUuid>/subagents/agent-*.jsonl`
// paths stay well below Windows' 260-char MAX_PATH even when remote CloudCLI dirs exceed 160 chars.
function shortenRemoteProjectDir(remoteDirName) {
  const raw = String(remoteDirName || "");
  const hash12 = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  let slug = raw.replace(/^(?:-home-workspace-?|-root-?)/, "");
  slug = slug.replace(/[a-f0-9]{32,}/gi, "");
  slug = slug.replace(/[^A-Za-z0-9._-]+/g, "-");
  slug = slug.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  slug = slug.slice(-32).replace(/^-+/, "");
  return `vps-${slug || "project"}-${hash12}`;
}

function spawnHelperOnce({ command, args, input, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const onAbort = () => {
      try {
        if (child && !child.killed) child.kill();
      } catch { /* best-effort kill */ }
      finish({ status: null, stdout: "", stderr: "Aborted", error: new Error("Aborted"), killed: true });
    };

    if (signal?.aborted) {
      finish({ status: null, stdout: "", stderr: "Aborted", error: new Error("Aborted"), killed: true });
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    try {
      child = cp.spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ status: null, stdout: "", stderr: "", error });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          if (child && !child.killed) child.kill();
        } catch { /* best-effort kill */ }
        finish({
          status: null,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: "Timed out waiting for VPS SSH helper",
          error: new Error("VPS SSH helper timed out"),
          timedOut: true,
        });
      }, timeoutMs);
      timer.unref?.();
    }

    child.on("error", (error) => {
      finish({
        status: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error,
      });
    });

    child.on("close", (code) => {
      finish({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: null,
      });
    });

    try {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    } catch { /* closed pipe */ }
  });
}

async function runPythonHelper({ script, payload, pythonPath, timeoutMs, signal, commandRunner }) {
  const serializedInput = JSON.stringify(payload);
  let res;
  if (typeof commandRunner === "function") {
    res = await Promise.resolve(commandRunner(pythonPath, ["-c", script], {
      input: serializedInput,
      encoding: "utf8",
      timeout: timeoutMs,
      signal,
    }));
  } else {
    res = await spawnHelperOnce({
      command: pythonPath,
      args: ["-c", script],
      input: serializedInput,
      timeoutMs,
      signal,
    });
    if (res?.error?.code === "ENOENT" && pythonPath === "python") {
      res = await spawnHelperOnce({
        command: "py",
        args: ["-3", "-c", script],
        input: serializedInput,
        timeoutMs,
        signal,
      });
    }
  }

  if (!res || res.error || res.status !== 0) {
    const rawMsg = res?.stderr?.trim() || res?.error?.message || `Python SSH helper exited with status ${res?.status}`;
    throw new Error(sanitizeSecretText(rawMsg, payload?.password));
  }

  try {
    return JSON.parse(res.stdout || "{}");
  } catch (err) {
    throw new Error(`Invalid JSON from VPS SSH helper: ${sanitizeSecretText(err?.message, payload?.password)}`);
  }
}

async function runOpenSshUsage({
  config, timeoutMs, connectTimeoutSec, signal, commandRunner, modelUsage = false,
}) {
  const knownHostsPath = (process.platform === "win32"
    ? config.knownHostsPath.replaceAll("\\", "/")
    : config.knownHostsPath).replaceAll("%", "%%");
  const args = [
    "-F", "none", "-T",
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "GlobalKnownHostsFile=none",
    "-o", `UserKnownHostsFile="${knownHostsPath}"`,
    "-o", `ConnectTimeout=${Math.ceil(connectTimeoutSec)}`,
    "-i", config.identityFile,
    "-p", String(config.port),
    "-l", config.username,
    "--", config.host, modelUsage ? "tokentracker-claude-model-usage" : "tokentracker-claude-usage",
  ];
  const res = typeof commandRunner === "function"
    ? await commandRunner("ssh", args, { encoding: "utf8", timeout: timeoutMs, signal })
    : await spawnHelperOnce({ command: "ssh", args, timeoutMs, signal });
  if (res?.error?.code === "ENOENT") throw new Error("OpenSSH client (ssh) was not found.");
  if (res?.timedOut) throw new Error("VPS Claude quota SSH command timed out.");
  if (res?.error || res?.status !== 0) {
    const detail = res?.stderr?.trim();
    throw new Error(detail || res?.error?.message || `VPS Claude quota SSH exited with status ${res?.status}.`);
  }
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new Error("Invalid quota response from VPS OpenSSH command.");
  }
}

function inferVpsPlanType(credentialsMeta) {
  const subType = typeof credentialsMeta?.subscriptionType === "string"
    ? credentialsMeta.subscriptionType.trim()
    : "";
  if (subType) return subType;
  const tier = typeof credentialsMeta?.rateLimitTier === "string"
    ? credentialsMeta.rateLimitTier.trim()
    : "";
  if (/max/i.test(tier)) return "max";
  if (/team/i.test(tier)) return "team";
  if (/pro/i.test(tier)) return "pro";
  return null;
}

function anyClaudeWindowResetElapsed(limits, nowMs) {
  if (!limits || typeof limits !== "object") return false;
  const windows = [
    limits.five_hour,
    limits.seven_day,
    limits.seven_day_opus,
    ...(Array.isArray(limits.weekly_scoped) ? limits.weekly_scoped : []),
  ];
  return windows.some((window) => {
    const resetMs = parseTimeMs(window?.resets_at);
    return resetMs !== null && resetMs <= nowMs;
  });
}

function carryForwardReset(primaryWindow, sampledAtMs) {
  const resetAt = typeof primaryWindow?.resets_at === "string" ? primaryWindow.resets_at : null;
  if (!resetAt) return null;
  const resetMs = parseTimeMs(resetAt);
  return resetMs !== null && resetMs > sampledAtMs ? resetAt : null;
}

function anyClaudeWindowResetElapsedSince(limits, sinceMs, nowMs) {
  if (!limits || typeof limits !== "object") return false;
  const windows = [
    limits.five_hour,
    limits.seven_day,
    limits.seven_day_opus,
    ...(Array.isArray(limits.weekly_scoped) ? limits.weekly_scoped : []),
  ];
  return windows.some((window) => {
    const resetMs = parseTimeMs(window?.resets_at);
    return resetMs !== null && resetMs > sinceMs && resetMs <= nowMs;
  });
}

function parsePrimaryClaudeCandidate(claudeJson) {
  const cached = claudeJson?.cachedUsageUtilization;
  const primaryAtMs = Number(cached?.fetchedAtMs);
  if (!cached?.utilization || typeof cached.utilization !== "object" || primaryAtMs <= 0 || !Number.isFinite(new Date(primaryAtMs).getTime())) {
    return null;
  }
  const cachedAccount = typeof cached.accountUuid === "string" ? cached.accountUuid.trim() : null;
  const oauthAccount = typeof claudeJson?.oauthAccountUuid === "string" ? claudeJson.oauthAccountUuid.trim() : null;
  if (cachedAccount && oauthAccount && cachedAccount !== oauthAccount) {
    return null;
  }
  const mapped = mapClaudeUsageBody(cached.utilization);
  return hasAnyClaudeWindow(mapped) ? { sampledAtMs: primaryAtMs, mapped } : null;
}

function parseWindowSnapshotCandidate(sample, primary, nowMs) {
  const atSec = Number(sample?.sampled_at);
  const atMs = Number.isFinite(atSec) && atSec > 0 ? atSec * 1000 : NaN;
  if (
    sample?.state !== "available"
    || !sample?.windows
    || typeof sample.windows !== "object"
    || !Number.isFinite(new Date(atMs).getTime())
  ) {
    return null;
  }
  const referenceMs = Math.max(atMs, Number.isFinite(nowMs) ? nowMs : atMs);
  const fivePct = clampPercent(sample.windows?.five_hour?.used);
  const sevenPct = clampPercent(sample.windows?.seven_day?.used);
  const mapped = {
    five_hour: fivePct !== null
      ? { utilization: fivePct, resets_at: carryForwardReset(primary?.mapped?.five_hour, referenceMs) }
      : null,
    seven_day: sevenPct !== null
      ? { utilization: sevenPct, resets_at: carryForwardReset(primary?.mapped?.seven_day, referenceMs) }
      : null,
    seven_day_opus: null,
    weekly_scoped: null,
    extra_usage: null,
  };
  return hasAnyClaudeWindow(mapped) ? { sampledAtMs: atMs, mapped } : null;
}

function normalizeVpsClaudeSnapshot({ claudeJson, snapshotJson, credentialsMeta, activeRefresh = null, nowMs = Date.now() } = {}) {
  const planType = inferVpsPlanType(credentialsMeta);
  const primary = parsePrimaryClaudeCandidate(claudeJson);

  const active = parseWindowSnapshotCandidate(activeRefresh, primary, nowMs);
  if (active && nowMs - active.sampledAtMs <= STALE_SNAPSHOT_AGE_MS) {
    // The CLI result wins when the on-disk percentages disagree. A matching
    // snapshot can supply richer windows and reset metadata from the same query.
    const useSyncedPrimary = primary
      && Math.abs(primary.sampledAtMs - active.sampledAtMs) <= ACTIVE_PRIMARY_SYNC_SLOP_MS
      && ["five_hour", "seven_day"].every((key) =>
        !active.mapped[key] || primary.mapped[key]?.utilization === active.mapped[key].utilization)
      && !anyClaudeWindowResetElapsed(primary.mapped, Math.max(nowMs, active.sampledAtMs));
    return {
      configured: true,
      error: null,
      plan_type: planType,
      ...(useSyncedPrimary ? primary.mapped : active.mapped),
      cached: false,
      cached_at: new Date(active.sampledAtMs).toISOString(),
      stale: false,
      source: "vps-usage-cli",
    };
  }

  const secondary = parseWindowSnapshotCandidate(snapshotJson, primary, Number.NaN);
  const chosen = primary && secondary
    ? (primary.sampledAtMs >= secondary.sampledAtMs ? primary : secondary)
    : (primary || secondary);

  if (!chosen) return null;

  const ageMs = nowMs - chosen.sampledAtMs;
  const stale = Boolean(ageMs > STALE_SNAPSHOT_AGE_MS || anyClaudeWindowResetElapsed(chosen.mapped, nowMs));

  return {
    configured: true,
    error: null,
    plan_type: planType,
    ...chosen.mapped,
    cached: true,
    cached_at: new Date(chosen.sampledAtMs).toISOString(),
    stale,
    source: "vps-cache",
  };
}

function readLocalVpsLimitsCache({ trackerDir, home, host, refreshCooldownMs = DEFAULT_REFRESH_COOLDOWN_MS, nowMs } = {}) {
  const cachePath = path.join(resolveVpsTrackerDir({ trackerDir, home }), VPS_CLAUDE_LIMITS_CACHE_FILE);
  const raw = readCacheJson(cachePath);
  if (!raw || typeof raw !== "object") {
    return { fresh: null, fallback: null, activeCache: null, raw: null, errorCooldownUntilMs: 0, refreshedAtMs: 0, cachePath };
  }
  if (host && raw.host && raw.host !== host) {
    return { fresh: null, fallback: null, activeCache: null, raw: null, errorCooldownUntilMs: 0, refreshedAtMs: 0, cachePath };
  }
  const fetchedAtMs = Number(raw.fetched_at_ms);
  const refreshedAtMs = Number.isFinite(Number(raw.refreshed_at_ms)) ? Number(raw.refreshed_at_ms) : 0;
  const errorCooldownUntilMs = Number.isFinite(Number(raw.error_cooldown_until_ms)) ? Number(raw.error_cooldown_until_ms) : 0;
  const errorCache = errorCooldownUntilMs > nowMs && typeof raw.refresh_error === "string"
    ? { configured: true, error: raw.refresh_error }
    : null;
  const snapshot = raw.snapshot;
  if (!snapshot || typeof snapshot !== "object" || !hasAnyClaudeWindow(snapshot)) {
    return { fresh: null, fallback: null, activeCache: errorCache, raw, errorCooldownUntilMs, refreshedAtMs, cachePath };
  }
  const cachedAtMs = parseTimeMs(snapshot.cached_at) ?? fetchedAtMs;
  if (!Number.isFinite(cachedAtMs) || nowMs - cachedAtMs > DEFAULT_LIMITS_CACHE_MAX_AGE_MS) {
    return { fresh: null, fallback: null, activeCache: errorCache, raw, errorCooldownUntilMs, refreshedAtMs, cachePath };
  }

  const windowElapsed = anyClaudeWindowResetElapsed(snapshot, nowMs);
  const ageExceeded = nowMs - cachedAtMs > STALE_SNAPSHOT_AGE_MS;
  const recomputedStale = Boolean(ageExceeded || windowElapsed);
  const fresh = Number.isFinite(fetchedAtMs) && nowMs >= fetchedAtMs && nowMs - fetchedAtMs < DEFAULT_LIMITS_FRESH_TTL_MS
    ? { ...snapshot, cached: true, stale: recomputedStale }
    : null;
  const fallback = {
    ...snapshot,
    cached: true,
    stale: true,
    source: "disk-cache",
  };

  let activeCache = null;
  const inCooldown = refreshedAtMs > 0 && nowMs >= refreshedAtMs && (nowMs - refreshedAtMs) < refreshCooldownMs;
  const inErrorCooldown = errorCooldownUntilMs > nowMs;
  const resetElapsedSinceRefresh = anyClaudeWindowResetElapsedSince(snapshot, refreshedAtMs, nowMs);
  if (inErrorCooldown || (inCooldown && !resetElapsedSinceRefresh)) {
    const keepLive = snapshot.source === "vps-usage-cli" && !recomputedStale && !inErrorCooldown;
    activeCache = {
      ...snapshot,
      cached: !keepLive,
      stale: !keepLive,
    };
  }

  return { fresh, fallback, activeCache, raw, errorCooldownUntilMs, refreshedAtMs, cachePath };
}

function errorCooldownMsForReason(reason) {
  return /429|rate.?limit/i.test(String(reason || ""))
    ? RATE_LIMIT_ERROR_COOLDOWN_MS
    : DEFAULT_ERROR_COOLDOWN_MS;
}

async function fetchVpsClaudeLimitsUncached({
  config,
  cacheHost,
  commandRunner,
  nowMs,
  providerTimeoutMs,
  signal,
  cacheState,
}) {
  const { cachePath, fallback, refreshedAtMs } = cacheState;
  const helperTimeoutMs = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? Math.max(1500, providerTimeoutMs - 1500)
    : 20_500;
  const connectTimeoutSec = Math.min(8, Math.max(2, (helperTimeoutMs / 1000) * 0.4));

  if (config.refreshMode === "safe-code-usage" || config.refreshMode === OPENSSH_USAGE_MODE) {
    const refreshTimeoutSec = Math.max(6, Math.min(18, (helperTimeoutMs / 1000) - 2.5));
    try {
      const helperRes = config.refreshMode === OPENSSH_USAGE_MODE
        ? await runOpenSshUsage({ config, timeoutMs: helperTimeoutMs, connectTimeoutSec, signal, commandRunner })
        : await runPythonHelper({
            script: PYTHON_SAFE_CODE_REFRESH_HELPER,
            payload: {
              host: config.host,
              port: config.port,
              username: config.username,
              password: config.password,
              remoteHome: config.remoteHome,
              knownHostsPath: config.knownHostsPath,
              refreshUser: config.refreshUser,
              refreshScriptPath: config.refreshScriptPath,
              connectTimeoutSec,
              refreshTimeoutSec,
            },
            pythonPath: config.pythonPath,
            timeoutMs: helperTimeoutMs,
            signal,
            commandRunner,
          });

      const activeNormalized = helperRes?.activeRefreshExitCode === 0 && helperRes?.activeRefresh?.state === "available"
        ? normalizeVpsClaudeSnapshot({
            claudeJson: helperRes?.claudeJson,
            snapshotJson: helperRes?.snapshotJson,
            credentialsMeta: helperRes?.credentialsMeta,
            activeRefresh: helperRes.activeRefresh,
            nowMs,
          })
        : null;

      if (activeNormalized?.source === "vps-usage-cli") {
        writeCacheJsonAtomic(cachePath, {
          host: cacheHost,
          fetched_at_ms: nowMs,
          refreshed_at_ms: nowMs,
          error_cooldown_until_ms: 0,
          snapshot: activeNormalized,
        });
        return activeNormalized;
      }

      const reason = sanitizeSecretText(
        helperRes?.activeRefresh?.reason || helperRes?.activeRefreshError || "Safe Code usage refresh unavailable.",
        config.password,
      );
      const cooldownUntil = nowMs + errorCooldownMsForReason(reason);
      const passiveFallback = normalizeVpsClaudeSnapshot({
        claudeJson: helperRes?.claudeJson,
        snapshotJson: helperRes?.snapshotJson,
        credentialsMeta: helperRes?.credentialsMeta,
        activeRefresh: null,
        nowMs,
      });
      const cachedRow = passiveFallback
        && (!fallback || parseTimeMs(passiveFallback.cached_at) >= parseTimeMs(fallback.cached_at))
        ? { ...passiveFallback, stale: true }
        : fallback;

      writeCacheJsonAtomic(cachePath, {
        host: cacheHost,
        fetched_at_ms: nowMs,
        refreshed_at_ms: refreshedAtMs,
        error_cooldown_until_ms: cooldownUntil,
        refresh_error: reason,
        snapshot: cachedRow || cacheState.raw?.snapshot || null,
      });

      if (cachedRow) return cachedRow;
      return {
        configured: true,
        error: reason,
      };
    } catch (err) {
      const safeMsg = sanitizeSecretText(err?.message || "Failed to refresh VPS Claude Code quota.", config.password);
      writeCacheJsonAtomic(cachePath, {
        host: cacheHost,
        fetched_at_ms: nowMs,
        refreshed_at_ms: refreshedAtMs,
        error_cooldown_until_ms: nowMs + errorCooldownMsForReason(safeMsg),
        refresh_error: safeMsg,
        snapshot: cacheState.raw?.snapshot || null,
      });
      if (fallback) return fallback;
      return { configured: true, error: safeMsg };
    }
  }

  try {
    const helperRes = await runPythonHelper({
      script: PYTHON_SFTP_HELPER,
      payload: {
        action: "read_limits",
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        remoteHome: config.remoteHome,
        knownHostsPath: config.knownHostsPath,
        connectTimeoutSec,
      },
      pythonPath: config.pythonPath,
      timeoutMs: helperTimeoutMs,
      signal,
      commandRunner,
    });

    const normalized = normalizeVpsClaudeSnapshot({
      claudeJson: helperRes?.claudeJson,
      snapshotJson: helperRes?.snapshotJson,
      credentialsMeta: helperRes?.credentialsMeta,
      nowMs,
    });

    if (!normalized) {
      if (fallback) return fallback;
      return { configured: true, error: "No passive Claude Code usage snapshot found on VPS." };
    }

    writeCacheJsonAtomic(cachePath, {
      host: cacheHost,
      fetched_at_ms: nowMs,
      refreshed_at_ms: refreshedAtMs,
      error_cooldown_until_ms: 0,
      snapshot: normalized,
    });
    return normalized;
  } catch (err) {
    if (fallback) return fallback;
    return {
      configured: true,
      error: sanitizeSecretText(err?.message || "Failed to read VPS Claude Code quota.", config.password),
    };
  }
}

async function fetchVpsClaudeLimits({
  home,
  trackerDir,
  env,
  commandRunner,
  nowMs = Date.now(),
  providerTimeoutMs = 22_000,
  forceRefresh = false,
  signal,
} = {}) {
  const localConfig = readVpsClaudeConfig({ home, trackerDir, env });
  if (!localConfig) return { configured: false };
  if (localConfig.sshUsageInvalid) return { configured: true, error: "Invalid VPS Claude sshUsage configuration." };
  const config = localConfig.sshUsage
    ? { ...localConfig, ...localConfig.sshUsage, refreshMode: OPENSSH_USAGE_MODE }
    : localConfig;
  const cacheHost = config.refreshMode === OPENSSH_USAGE_MODE
    ? `ssh://${config.username}@${config.host.toLowerCase()}:${config.port}`
    : config.host;

  const cacheState = readLocalVpsLimitsCache({
    trackerDir,
    home,
    host: cacheHost,
    refreshCooldownMs: config.refreshCooldownMs,
    nowMs,
  });

  if (!forceRefresh) {
    if (config.refreshMode !== "passive" && cacheState.activeCache) {
      return cacheState.activeCache;
    }
    if (config.refreshMode === "passive" && cacheState.fresh) {
      return cacheState.fresh;
    }
  }

  const key = `${cacheState.cachePath}:${cacheHost}:${config.refreshMode}`;
  const existing = inFlightLimitsByKey.get(key);
  if (existing) return existing;

  const promise = fetchVpsClaudeLimitsUncached({
    config,
    cacheHost,
    commandRunner,
    nowMs,
    providerTimeoutMs,
    signal,
    cacheState,
  }).finally(() => {
    if (inFlightLimitsByKey.get(key) === promise) {
      inFlightLimitsByKey.delete(key);
    }
  });
  inFlightLimitsByKey.set(key, promise);
  return promise;
}

function resolveVpsClaudeMirrorDir({ home, trackerDir, env } = {}) {
  const config = readVpsClaudeConfig({ home, trackerDir, env });
  if (!config || !config.syncTranscripts) return null;
  return config.mirrorDir;
}

async function syncVpsClaudeTranscripts({
  home,
  trackerDir,
  env,
  commandRunner,
  force = false,
  nowMs = Date.now(),
  timeoutMs,
  signal,
} = {}) {
  const config = readVpsClaudeConfig({ home, trackerDir, env });
  if (!config || !config.syncTranscripts) {
    return { configured: false, skipped: true, downloaded: 0, unchanged: 0, mirrorRoot: null };
  }

  const mirrorRoot = config.mirrorDir;
  const mirrorProjectsDir = path.join(mirrorRoot, "projects");
  fssync.mkdirSync(mirrorProjectsDir, { recursive: true });

  const statePath = path.join(resolveVpsTrackerDir({ trackerDir, home }), VPS_CLAUDE_MIRROR_STATE_FILE);
  const sshUsage = config.sshUsage?.syncModelUsage ? config.sshUsage : null;
  const mirrorIdentity = sshUsage ? `ssh://${sshUsage.username}@${sshUsage.host}:${sshUsage.port}` : config.host;
  const savedState = readCacheJson(statePath);
  const prevState = savedState?.host === mirrorIdentity ? savedState : {};
  const existingFiles = prevState.files && typeof prevState.files === "object" && !Array.isArray(prevState.files)
    ? prevState.files
    : {};

  if (!force && Number.isFinite(Number(prevState.lastSyncAtMs)) && nowMs - Number(prevState.lastSyncAtMs) < config.syncIntervalMs) {
    return { configured: true, throttled: true, ok: true, mirrorRoot, downloaded: 0, unchanged: 0 };
  }

  const defaultTimeoutMs = force ? 60_000 : 25_000;
  const helperTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs;
  const softBudgetSec = Math.max(5, helperTimeoutMs / 1000 - 4);
  const connectTimeoutSec = Math.min(10, Math.max(2, (helperTimeoutMs / 1000) * 0.4));

  try {
    let helperRes;
    if (sshUsage) {
      const result = await runOpenSshUsage({
        config: sshUsage, timeoutMs: helperTimeoutMs, connectTimeoutSec, signal, commandRunner, modelUsage: true,
      });
      if (!result?.files || typeof result.files !== "object" || Array.isArray(result.files)) {
        throw new Error("Invalid Safe Code model usage export.");
      }
      const files = Object.entries(result.files);
      const hostHash = crypto.createHash("sha256").update(mirrorIdentity).digest("hex").slice(0, 12);
      const usageDir = path.join(mirrorProjectsDir, `safecode-ssh-${hostHash}`);
      fssync.mkdirSync(usageDir, { recursive: true });
      let downloaded = 0;
      for (const [id, rows] of files) {
        if (!/^[a-f0-9]{64}$/.test(id) || !Array.isArray(rows)) throw new Error("Invalid Safe Code model usage export.");
        const file = path.join(usageDir, `${id}.jsonl`);
        const body = rows.map((row) => JSON.stringify(row) + "\n").join("");
        const previous = await fssync.promises.readFile(file, "utf8").catch((err) => {
          if (err.code === "ENOENT") return "";
          throw err;
        });
        if (previous === body) continue;
        if (previous && body.startsWith(previous)) {
          await fssync.promises.appendFile(file, body.slice(previous.length), { mode: 0o600 });
        } else if (body) {
          await writeFileAtomic(file, body, { mode: 0o600 });
        }
        downloaded++;
      }
      helperRes = { scanned: files.length, downloaded, unchanged: files.length - downloaded };
    } else {
      helperRes = await runPythonHelper({
        script: PYTHON_SFTP_HELPER,
        payload: {
          action: "sync_transcripts",
          host: config.host,
          port: config.port,
          username: config.username,
          password: config.password,
          remoteHome: config.remoteHome,
          knownHostsPath: config.knownHostsPath,
          mirrorProjectsDir,
          existingFiles,
          connectTimeoutSec,
          softBudgetSec,
        },
        pythonPath: config.pythonPath,
        timeoutMs: helperTimeoutMs,
        signal,
        commandRunner,
      });
    }

    const mergedFiles = {
      ...existingFiles,
      ...(helperRes?.files && typeof helperRes.files === "object" ? helperRes.files : {}),
    };
    const isPartial = Boolean(helperRes?.partial);
    await writeFileAtomic(
      statePath,
      `${JSON.stringify({
        host: mirrorIdentity,
        lastSyncAtMs: nowMs,
        lastSuccessAtMs: isPartial ? (prevState.lastSuccessAtMs || nowMs) : nowMs,
        lastError: null,
        partial: isPartial,
        files: mergedFiles,
      }, null, 2)}\n`,
      { mode: 0o600 },
    );

    return {
      configured: true,
      ok: true,
      mirrorRoot,
      scanned: Number(helperRes?.scanned) || 0,
      downloaded: Number(helperRes?.downloaded) || 0,
      unchanged: Number(helperRes?.unchanged) || 0,
      partial: isPartial,
      errors: Array.isArray(helperRes?.errors) ? helperRes.errors : [],
    };
  } catch (err) {
    const safeError = sanitizeSecretText(err?.message || "VPS transcript mirror failed.", config.password);
    try {
      await writeFileAtomic(
        statePath,
        `${JSON.stringify({
          host: mirrorIdentity,
          lastSyncAtMs: nowMs,
          lastSuccessAtMs: prevState.lastSuccessAtMs || null,
          lastError: safeError,
          files: existingFiles,
        }, null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch { /* ignore state write failure on error */ }

    return {
      configured: true,
      ok: false,
      error: safeError,
      mirrorRoot,
      downloaded: 0,
      unchanged: 0,
    };
  }
}

module.exports = {
  VPS_CLAUDE_CONFIG_FILE,
  VPS_CLAUDE_LIMITS_CACHE_FILE,
  VPS_CLAUDE_MIRROR_STATE_FILE,
  DEFAULT_MIRROR_SUBDIR,
  DEFAULT_SYNC_INTERVAL_MS,
  DEFAULT_LIMITS_FRESH_TTL_MS,
  DEFAULT_REFRESH_MODE,
  DEFAULT_REFRESH_COOLDOWN_MS,
  DEFAULT_ERROR_COOLDOWN_MS,
  DEFAULT_REFRESH_SCRIPT_PATH,
  DEFAULT_REFRESH_USER,
  DEFAULT_LIMITS_CACHE_MAX_AGE_MS,
  PYTHON_SFTP_HELPER,
  PYTHON_SAFE_CODE_REFRESH_HELPER,
  extractClaudeScopedWeekly,
  mapClaudeUsageBody,
  resolveVpsTrackerDir,
  resolveVpsClaudeConfigPath,
  resolveVpsClaudeMirrorDir,
  readVpsClaudeConfig,
  shortenRemoteProjectDir,
  normalizeVpsClaudeSnapshot,
  fetchVpsClaudeLimits,
  syncVpsClaudeTranscripts,
};
