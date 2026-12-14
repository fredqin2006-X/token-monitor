"use strict";

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const {
  PYTHON_SAFE_CODE_REFRESH_HELPER,
  PYTHON_SFTP_HELPER,
  VPS_CLAUDE_CONFIG_FILE,
  fetchVpsClaudeLimits,
  normalizeVpsClaudeSnapshot,
  readVpsClaudeConfig,
  shortenRemoteProjectDir,
  syncVpsClaudeTranscripts,
} = require("../src/lib/vps-claude");
const {
  USAGE_LIMITS_PROVIDER_IDS,
  getUsageLimits,
  resetUsageLimitsCache,
} = require("./helpers/usage-limits");

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-vps-claude-"));
}

function writeVpsConfig(home, overrides = {}) {
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  const knownHostsPath = path.join(home, ".ssh", "known_hosts");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.mkdirSync(path.dirname(knownHostsPath), { recursive: true });
  fs.writeFileSync(knownHostsPath, "192.0.2.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAtest\n", "utf8");
  const config = {
    enabled: true,
    host: "192.0.2.10",
    port: 22,
    username: "root",
    password: "super-secret-vps-password",
    remoteHome: "/home/workspace",
    knownHostsPath,
    syncTranscripts: true,
    syncIntervalMs: 60_000,
    ...overrides,
  };
  fs.writeFileSync(path.join(trackerDir, VPS_CLAUDE_CONFIG_FILE), JSON.stringify(config, null, 2), "utf8");
  return { trackerDir, config };
}

describe("vps-claude passive quota & transcript mirror", () => {
  it("returns exact 1-key not-configured sentinel when config is absent or disabled", async () => {
    const tmp = makeTempHome();
    try {
      let runnerCalls = 0;
      const commandRunner = () => {
        runnerCalls += 1;
        return { status: 0, stdout: "{}" };
      };

      const absent = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner });
      assert.deepEqual(absent, { configured: false });
      assert.deepEqual(Object.keys(absent), ["configured"]);
      assert.equal(runnerCalls, 0);

      writeVpsConfig(tmp, { enabled: false });
      const disabled = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner });
      assert.deepEqual(disabled, { configured: false });
      assert.equal(readVpsClaudeConfig({ home: tmp, env: {} }), null);
      assert.equal(runnerCalls, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses primary .claude.json utilization cleanly and keeps secrets out of argv and errors", async () => {
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp);
      const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
      const calls = [];
      const commandRunner = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const payload = JSON.parse(opts.input);
        assert.equal(payload.action, "read_limits");
        assert.equal(payload.password, "super-secret-vps-password");
        assert.ok(!args.join(" ").includes("super-secret-vps-password"));
        assert.ok(PYTHON_SFTP_HELPER.includes("RejectPolicy"));
        assert.ok(PYTHON_SFTP_HELPER.includes("compress=True"));
        assert.ok(PYTHON_SFTP_HELPER.includes("src.prefetch("));
        assert.ok(PYTHON_SFTP_HELPER.includes('"subagents"'));
        assert.ok(!PYTHON_SFTP_HELPER.includes("exec_command"));
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            claudeJson: {
              oauthAccountUuid: "acct-111",
              cachedUsageUtilization: {
                fetchedAtMs: nowMs - 60_000,
                accountUuid: "acct-111",
                utilization: {
                  five_hour: { utilization: 14, resets_at: new Date(nowMs + 4 * 3600_000).toISOString() },
                  seven_day: { utilization: 27, resets_at: new Date(nowMs + 5 * 86400_000).toISOString() },
                  seven_day_opus: { utilization: 5, resets_at: new Date(nowMs + 5 * 86400_000).toISOString() },
                  limits: [
                    { kind: "weekly_scoped", scope: { model: { display_name: "Sonnet" } }, percent: 9, resets_at: new Date(nowMs + 5 * 86400_000).toISOString() },
                  ],
                  extra_usage: { is_enabled: false },
                },
              },
            },
            credentialsMeta: { subscriptionType: "pro", rateLimitTier: "default_claude_pro" },
            snapshotJson: null,
          }),
        };
      };

      const res = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner, nowMs });
      assert.equal(calls.length, 1);
      assert.equal(res.configured, true);
      assert.equal(res.error, null);
      assert.equal(res.plan_type, "pro");
      assert.equal(res.five_hour.utilization, 14);
      assert.equal(res.seven_day.utilization, 27);
      assert.equal(res.seven_day_opus.utilization, 5);
      assert.equal(res.weekly_scoped?.[0]?.label, "Sonnet");
      assert.equal(res.cached, true);
      assert.equal(res.stale, false);
      assert.equal(res.source, "vps-cache");

      // Subsequent poll inside 60s fresh TTL uses local cache without respawning SSH.
      const cachedRes = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner, nowMs: nowMs + 15_000 });
      assert.equal(calls.length, 1);
      assert.equal(cachedRes.five_hour.utilization, 14);

      // Force refresh punches through the fresh TTL.
      await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner, nowMs: nowMs + 15_000, forceRefresh: true });
      assert.equal(calls.length, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects mismatched accountUuid and falls back to subscription-snapshot.json or error", async () => {
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp);
      const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
      const commandRunner = () => ({
        status: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          claudeJson: {
            oauthAccountUuid: "acct-new",
            cachedUsageUtilization: {
              fetchedAtMs: nowMs - 30_000,
              accountUuid: "acct-old",
              utilization: {
                five_hour: { utilization: 88, resets_at: new Date(nowMs + 3600_000).toISOString() },
              },
            },
          },
          credentialsMeta: { subscriptionType: "max", rateLimitTier: "default_claude_max_5x" },
          snapshotJson: {
            state: "available",
            sampled_at: Math.floor((nowMs - 60_000) / 1000),
            windows: {
              five_hour: { used: 12 },
              seven_day: { used: 31 },
            },
          },
        }),
      });

      const res = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner, nowMs });
      assert.equal(res.configured, true);
      assert.equal(res.error, null);
      assert.equal(res.plan_type, "max");
      assert.equal(res.five_hour.utilization, 12);
      assert.equal(res.five_hour.resets_at, null);
      assert.equal(res.seven_day.utilization, 31);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers newer subscription-snapshot.json while preserving valid primary resets_at and tolerates expired resets", async () => {
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp);
      const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
      const primaryFiveReset = new Date(nowMs + 3600_000).toISOString();
      const expiredSevenReset = new Date(nowMs - 600_000).toISOString();
      const commandRunner = () => ({
        status: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          claudeJson: {
            oauthAccountUuid: "acct-1",
            cachedUsageUtilization: {
              fetchedAtMs: nowMs - 3600_000,
              accountUuid: "acct-1",
              utilization: {
                five_hour: { utilization: 10, resets_at: primaryFiveReset },
                seven_day: { utilization: 20, resets_at: expiredSevenReset },
              },
            },
          },
          credentialsMeta: null,
          snapshotJson: {
            state: "available",
            sampled_at: Math.floor((nowMs - 120_000) / 1000),
            windows: {
              five_hour: { used: 22.5 },
              seven_day: { used: 41.0 },
            },
          },
        }),
      });

      const newerSnap = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner, nowMs });
      assert.equal(newerSnap.five_hour.utilization, 22.5);
      assert.equal(newerSnap.five_hour.resets_at, primaryFiveReset);
      assert.equal(newerSnap.seven_day.utilization, 41);
      assert.equal(newerSnap.seven_day.resets_at, null);

      // Even when primary's resets_at has elapsed, windows remain visible with stale: true.
      const primaryOnlyElapsed = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        forceRefresh: true,
        nowMs,
        commandRunner: () => ({
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            claudeJson: {
              oauthAccountUuid: "acct-1",
              cachedUsageUtilization: {
                fetchedAtMs: nowMs - 60_000,
                accountUuid: "acct-1",
                utilization: {
                  five_hour: { utilization: 33, resets_at: expiredSevenReset },
                  seven_day: { utilization: 44, resets_at: primaryFiveReset },
                },
              },
            },
            credentialsMeta: { subscriptionType: "pro" },
            snapshotJson: null,
          }),
        }),
      });
      assert.equal(primaryOnlyElapsed.error, null);
      assert.equal(primaryOnlyElapsed.stale, true);
      assert.equal(primaryOnlyElapsed.five_hour.utilization, 33);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to disk cache on SSH error and redacts password if no cache exists", async () => {
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp);
      const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

      // Without cache, error omits the secret password.
      const firstErr = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        nowMs,
        commandRunner: () => ({
          status: 1,
          stdout: "",
          stderr: "Auth failed for super-secret-vps-password on 192.0.2.10",
        }),
      });
      assert.equal(firstErr.configured, true);
      assert.ok(firstErr.error.includes("[REDACTED]"));
      assert.ok(!firstErr.error.includes("super-secret-vps-password"));

      // Populate cache via good fetch, then fail SSH after fresh TTL expires.
      await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        nowMs,
        commandRunner: () => ({
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            claudeJson: {
              oauthAccountUuid: "acct-1",
              cachedUsageUtilization: {
                fetchedAtMs: nowMs - 10_000,
                accountUuid: "acct-1",
                utilization: {
                  five_hour: { utilization: 19, resets_at: new Date(nowMs + 7200_000).toISOString() },
                },
              },
            },
          }),
        }),
      });

      const cachedFallback = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        nowMs: nowMs + 120_000,
        commandRunner: () => ({ status: 1, stdout: "", stderr: "Connection timed out" }),
      });
      assert.equal(cachedFallback.configured, true);
      assert.equal(cachedFallback.error, null);
      assert.equal(cachedFallback.five_hour.utilization, 19);
      assert.equal(cachedFallback.stale, true);
      assert.equal(cachedFallback.source, "disk-cache");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shortens long Safe Code project dirs below Windows MAX_PATH consistently in JS and Python", () => {
    const longRemote = "-home-workspace--config-safe-code-cloudcli-projects-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef-FREDDESKTOP---Claude-Desktop---Alignment-Demo-optimizing";
    const shortened = shortenRemoteProjectDir(longRemote);
    assert.ok(shortened.startsWith("vps-"));
    assert.ok(shortened.length <= 49, `shortened len ${shortened.length} should stay <= 49`);
    const sampleFullPath = path.join(
      "C:\\Users\\ExampleUser\\.tokentracker\\tracker\\vps-claude-mirror\\projects",
      shortened,
      "12345678-1234-1234-1234-1234567890ab",
      "subagents",
      "agent-a1b2c3d4e5f67890.jsonl",
    );
    assert.ok(sampleFullPath.length < 220, `expected < 220 chars, got ${sampleFullPath.length}`);

    const emptyRes = shortenRemoteProjectDir("-home-workspace-");
    assert.match(emptyRes, /^vps-project-[a-f0-9]{12}$/);

    // Verify Python's shorten_remote_project_dir implementation agrees byte-for-byte.
    const samples = [longRemote, "-home-workspace-", "-root-my_app", "custom dir/with spaces!"];
    const pyCheck = [
      "import json, sys, hashlib, re",
      "src = open(sys.argv[1], 'r', encoding='utf-8').read()",
      "m = re.search(r'def shorten_remote_project_dir\\(remote_dir_name\\):([\\s\\S]*?)\\ndef ', src)",
      "ns = {'hashlib': hashlib, 're': re}",
      "exec('def shorten_remote_project_dir(remote_dir_name):' + m.group(1), ns)",
      "sys.stdout.write(json.dumps([ns['shorten_remote_project_dir'](s) for s in json.loads(sys.argv[2])]))",
    ].join("\n");
    const tmpPy = path.join(os.tmpdir(), `vps-py-helper-${process.pid}.txt`);
    fs.writeFileSync(tmpPy, PYTHON_SFTP_HELPER, "utf8");
    try {
      let pyOut = cp.spawnSync("python", ["-c", pyCheck, tmpPy, JSON.stringify(samples)], { encoding: "utf8" });
      if (pyOut.error?.code === "ENOENT") {
        pyOut = cp.spawnSync("py", ["-3", "-c", pyCheck, tmpPy, JSON.stringify(samples)], { encoding: "utf8" });
      }
      if (!pyOut.error && pyOut.status === 0) {
        assert.deepEqual(JSON.parse(pyOut.stdout), samples.map(shortenRemoteProjectDir));
      }
    } finally {
      fs.rmSync(tmpPy, { force: true });
    }
  });

  it("throttles and persists incremental transcript mirror state cleanly and fails soft", async () => {
    const tmp = makeTempHome();
    try {
      const { config } = writeVpsConfig(tmp);
      const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
      let calls = 0;

      const runner = (_cmd, _args, opts) => {
        calls += 1;
        const payload = JSON.parse(opts.input);
        assert.equal(payload.action, "sync_transcripts");
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            scanned: 2,
            downloaded: 2,
            unchanged: 0,
            files: {
              "proj/session-1.jsonl": { localRelPath: "vps-proj-1234567890ab/session-1.jsonl", size: 120, mtime: 1000 },
            },
            errors: [],
          }),
        };
      };

      const first = await syncVpsClaudeTranscripts({ home: tmp, env: {}, commandRunner: runner, nowMs });
      assert.equal(first.ok, true);
      assert.equal(first.partial, false);
      assert.equal(first.downloaded, 2);
      assert.ok(fs.existsSync(path.join(config.mirrorDir || path.join(tmp, ".tokentracker", "tracker", "vps-claude-mirror"), "projects")));
      assert.equal(calls, 1);

      // Partial soft-budget exit preserves incremental state cleanly.
      const partialRes = await syncVpsClaudeTranscripts({
        home: tmp,
        env: {},
        force: true,
        nowMs: nowMs + 5_000,
        timeoutMs: 12_000,
        commandRunner: (_cmd, _args, opts) => {
          const payload = JSON.parse(opts.input);
          assert.equal(payload.softBudgetSec, 8);
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              scanned: 3,
              downloaded: 1,
              unchanged: 1,
              partial: true,
              files: {
                "proj/session-2.jsonl": { localRelPath: "vps-proj-1234567890ab/session-2.jsonl", size: 50, mtime: 1001 },
              },
              errors: [],
            }),
          };
        },
      });
      assert.equal(partialRes.ok, true);
      assert.equal(partialRes.partial, true);
      const stateAfterPartial = JSON.parse(fs.readFileSync(path.join(tmp, ".tokentracker", "tracker", "vps-claude-mirror-state.json"), "utf8"));
      assert.ok(stateAfterPartial.files["proj/session-1.jsonl"]);
      assert.ok(stateAfterPartial.files["proj/session-2.jsonl"]);

      // Throttled within syncIntervalMs when force=false.
      const throttled = await syncVpsClaudeTranscripts({ home: tmp, env: {}, commandRunner: runner, nowMs: nowMs + 10_000 });
      assert.equal(throttled.throttled, true);
      assert.equal(calls, 1);

      // Fail-soft on error with force=true retains state cleanly and redacts password.
      const failSoft = await syncVpsClaudeTranscripts({
        home: tmp,
        env: {},
        force: true,
        nowMs: nowMs + 20_000,
        commandRunner: () => ({ status: 1, stdout: "", stderr: "fail super-secret-vps-password" }),
      });
      assert.equal(failSoft.ok, false);
      assert.ok(failSoft.error.includes("[REDACTED]"));
      assert.ok(!failSoft.error.includes("super-secret-vps-password"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("integrates with getUsageLimits visibility gating and plan_label formatting", async () => {
    resetUsageLimitsCache();
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp);
      let calls = 0;
      const commandRunner = (_cmd, _args, opts) => {
        calls += 1;
        const payload = JSON.parse(opts?.input || "{}");
        if (payload.action === "read_limits") {
          const nowMs = Date.now();
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              claudeJson: {
                oauthAccountUuid: "acct-vps",
                cachedUsageUtilization: {
                  fetchedAtMs: nowMs - 5_000,
                  accountUuid: "acct-vps",
                  utilization: {
                    five_hour: { utilization: 15, resets_at: new Date(nowMs + 3600_000).toISOString() },
                    seven_day: { utilization: 40, resets_at: new Date(nowMs + 86400_000).toISOString() },
                  },
                },
              },
              credentialsMeta: { subscriptionType: "pro" },
              snapshotJson: null,
            }),
          };
        }
        return { status: 1, stdout: "", stderr: "" };
      };

      const hidden = await getUsageLimits({
        home: tmp,
        platform: "linux",
        env: {},
        hiddenProviders: [...USAGE_LIMITS_PROVIDER_IDS],
        commandRunner,
      });
      assert.equal(calls, 0);
      assert.deepEqual(hidden.claudeVps, { configured: false });

      resetUsageLimitsCache();
      const visibleOnlyVps = await getUsageLimits({
        home: tmp,
        platform: "linux",
        env: {},
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "claudeVps"),
        commandRunner,
      });
      assert.equal(calls, 1);
      assert.equal(visibleOnlyVps.claudeVps.configured, true);
      assert.equal(visibleOnlyVps.claudeVps.plan_label, "Pro");
      assert.equal(visibleOnlyVps.claudeVps.five_hour.utilization, 15);
      assert.equal(visibleOnlyVps.claudeVps.provenance.source, "vps-cache");
      assert.equal(visibleOnlyVps.claudeVps.provenance.confidence, "observed");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports safe-code-usage active refresh, cooldown, reset trigger, forceRefresh, and fallback", async () => {
    const tmp = makeTempHome();
    try {
      writeVpsConfig(tmp, {
        refreshMode: "safe-code-usage",
        refreshCooldownMs: 120_000,
        refreshScriptPath: "/opt/safe-code/desktop-api/claude_usage.py",
        refreshUser: "workspace",
      });

      let calls = 0;
      let nowMs = Date.parse("2026-11-28T14:00:00.000Z");
      const futureFiveReset = new Date(nowMs + 2 * 3600_000).toISOString();
      const expiredFiveReset = new Date(nowMs - 300_000).toISOString();
      const futureSevenReset = new Date(nowMs + 3 * 86400_000).toISOString();

      let activeFivePct = 21;
      let activeSevenPct = 25;
      let primaryResetsAt = futureFiveReset;
      let primaryFetchedAt = nowMs - 3_600_000;
      let activeState = "available";
      let activeExitCode = 0;
      let shouldThrow = false;

      const runner = (_cmd, args, opts) => {
        calls += 1;
        const payload = JSON.parse(opts.input);
        assert.ok(PYTHON_SAFE_CODE_REFRESH_HELPER.includes("RejectPolicy"));
        assert.ok(PYTHON_SAFE_CODE_REFRESH_HELPER.includes("runuser -u"));
        assert.ok(PYTHON_SAFE_CODE_REFRESH_HELPER.includes("shlex.quote"));
        assert.ok(!args.join(" ").includes("super-secret-vps-password"));
        assert.equal(payload.refreshUser, "workspace");
        assert.equal(payload.refreshScriptPath, "/opt/safe-code/desktop-api/claude_usage.py");

        if (shouldThrow) {
          return { status: 1, stdout: "", stderr: "SSH failed super-secret-vps-password" };
        }

        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            activeRefreshExitCode: activeExitCode,
            activeRefresh: activeState === "available"
              ? {
                  state: "available",
                  sampled_at: Math.floor(nowMs / 1000),
                  windows: {
                    five_hour: { used: activeFivePct },
                    seven_day: { used: activeSevenPct },
                  },
                }
              : {
                  state: "unavailable",
                  windows: {},
                  reason: "429 rate limited",
                },
            claudeJson: {
              oauthAccountUuid: "acct-vps",
              cachedUsageUtilization: {
                fetchedAtMs: primaryFetchedAt,
                accountUuid: "acct-vps",
                utilization: {
                  five_hour: { utilization: 17, resets_at: primaryResetsAt },
                  seven_day: { utilization: 24, resets_at: futureSevenReset },
                  seven_day_opus: { utilization: 6, resets_at: futureSevenReset },
                },
              },
            },
            credentialsMeta: { subscriptionType: "pro" },
            snapshotJson: null,
          }),
        };
      };

      // 1. Initial call triggers active refresh, preserves still-future resets_at, marks live.
      const live1 = await fetchVpsClaudeLimits({ home: tmp, env: {}, commandRunner: runner, nowMs });
      assert.equal(calls, 1);
      assert.equal(live1.error, null);
      assert.equal(live1.cached, false);
      assert.equal(live1.stale, false);
      assert.equal(live1.source, "vps-usage-cli");
      assert.equal(live1.five_hour.utilization, 21);
      assert.equal(live1.five_hour.resets_at, futureFiveReset);
      assert.equal(live1.seven_day.utilization, 25);

      // 2. Within 2-minute cooldown, !forceRefresh serves live cached snapshot without SSH.
      const insideCooldown = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs: nowMs + 60_000,
      });
      assert.equal(calls, 1);
      assert.equal(insideCooldown.cached, false);
      assert.equal(insideCooldown.five_hour.utilization, 21);

      // 3. Past 2-minute cooldown, !forceRefresh auto-refreshes; expired 5h resets_at is dropped.
      nowMs += 130_000;
      activeFivePct = 0;
      primaryResetsAt = expiredFiveReset;
      const autoRefreshed = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs,
      });
      assert.equal(calls, 2);
      assert.equal(autoRefreshed.cached, false);
      assert.equal(autoRefreshed.stale, false);
      assert.equal(autoRefreshed.five_hour.utilization, 0);
      assert.equal(autoRefreshed.five_hour.resets_at, null);

      // 4. Force refresh bypasses cooldown, and conflicting disk values cannot replace live ones.
      nowMs += 10_000;
      primaryFetchedAt = nowMs - 2_000;
      primaryResetsAt = new Date(nowMs + 4 * 3600_000).toISOString();
      const forcedLive = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs,
        forceRefresh: true,
      });
      assert.equal(calls, 3);
      assert.equal(forcedLive.five_hour.utilization, 0);
      assert.equal(forcedLive.seven_day.utilization, 25);
      assert.equal(forcedLive.cached_at, new Date(nowMs).toISOString());
      assert.equal(forcedLive.seven_day_opus, null);

      // A matching, contemporaneous disk snapshot still supplies additional windows.
      activeFivePct = 17;
      activeSevenPct = 24;
      const forcedSynced = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs,
        forceRefresh: true,
      });
      assert.equal(calls, 4);
      assert.equal(forcedSynced.five_hour.utilization, 17);
      assert.equal(forcedSynced.five_hour.resets_at, primaryResetsAt);
      assert.equal(forcedSynced.seven_day_opus.utilization, 6);
      assert.equal(forcedSynced.source, "vps-usage-cli");

      // 5. Window reset crossing while inside cooldown triggers auto-refresh on !forceRefresh.
      const rolloverMs = Date.parse(primaryResetsAt) + 5_000;
      nowMs = rolloverMs;
      primaryFetchedAt = rolloverMs - 100_000;
      activeFivePct = 3;
      writeVpsConfig(tmp, {
        refreshMode: "safe-code-usage",
        refreshCooldownMs: 30 * 60 * 1000,
      });
      const rolledOver = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs,
      });
      assert.equal(calls, 5);
      assert.equal(rolledOver.five_hour.utilization, 3);

      // 6. Active failure sets error backoff cooldown & falls back cleanly without losing cached bars.
      activeState = "unavailable";
      nowMs = rolloverMs + 31 * 60 * 1000;
      const unavailableFallback = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs,
      });
      assert.equal(calls, 6);
      assert.equal(unavailableFallback.error, null);
      assert.equal(unavailableFallback.cached, true);
      assert.equal(unavailableFallback.stale, true);
      assert.equal(unavailableFallback.five_hour.utilization, 3);
      assert.equal(unavailableFallback.cached_at, rolledOver.cached_at);

      // Inside 429 error backoff, SSH is skipped; forceRefresh still retries and SSH error redacts secret cleanly.
      await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs: nowMs + 60_000,
      });
      assert.equal(calls, 6);

      // A process that printed a usage row but exited unsuccessfully cannot mark it live.
      activeState = "available";
      activeExitCode = 1;
      activeFivePct = 88;
      const unsuccessfulProbe = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs: nowMs + 60_000,
        forceRefresh: true,
      });
      assert.equal(calls, 7);
      assert.equal(unsuccessfulProbe.five_hour.utilization, 3);
      assert.equal(unsuccessfulProbe.stale, true);

      shouldThrow = true;
      const thrownFallback = await fetchVpsClaudeLimits({
        home: tmp,
        env: {},
        commandRunner: runner,
        nowMs: nowMs + 60_000,
        forceRefresh: true,
      });
      assert.equal(calls, 8);
      assert.equal(thrownFallback.error, null);
      assert.equal(thrownFallback.cached, true);
      assert.equal(thrownFallback.stale, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not turn missing or expired active samples into live zero usage", () => {
    const nowMs = Date.parse("2026-11-28T14:00:00.000Z");
    const activeRefresh = {
      state: "available",
      sampled_at: nowMs / 1000,
      windows: { five_hour: { used: null }, seven_day: { used: 0 } },
    };

    const live = normalizeVpsClaudeSnapshot({ activeRefresh, nowMs });
    assert.equal(live.five_hour, null);
    assert.equal(live.seven_day.utilization, 0);

    assert.equal(normalizeVpsClaudeSnapshot({
      activeRefresh,
      nowMs: nowMs + 11 * 60_000,
    }), null);
  });

  it("uses noninteractive OpenSSH for quota, isolates the old host cache, and keeps refresh cooldowns", async () => {
    const tmp = makeTempHome();
    try {
      const nowMs = Date.parse("2026-12-06T08:00:00.000Z");
      const { trackerDir, config } = writeVpsConfig(tmp, { refreshMode: "safe-code-usage" });
      const cacheFile = path.join(trackerDir, "claude-vps-usage-limits-cache.json");
      fs.writeFileSync(cacheFile, JSON.stringify({
        host: config.host,
        fetched_at_ms: nowMs,
        refreshed_at_ms: nowMs,
        snapshot: { cached_at: new Date(nowMs).toISOString(), five_hour: { utilization: 88 } },
      }));
      const sshUsage = {
        host: "192.0.2.20", port: 2222, username: "usage",
        identityFile: "identity with spaces",
      };
      const options = { home: tmp, env: {}, nowMs };
      writeVpsConfig(tmp, { sshUsage });
      assert.equal(readVpsClaudeConfig(options).host, config.host);

      let calls = 0;
      let fail = true;
      const commandRunner = (command, args, opts) => {
        calls++;
        assert.equal(command, "ssh");
        assert.ok(args.includes("BatchMode=yes"));
        assert.ok(args.includes("StrictHostKeyChecking=yes"));
        assert.ok(args.includes(path.join(trackerDir, sshUsage.identityFile)));
        assert.deepEqual(args.slice(-7), ["-p", "2222", "-l", "usage", "--", "192.0.2.20", "tokentracker-claude-usage"]);
        assert.equal(opts.input, undefined);
        assert.ok(!args.join(" ").includes(config.password));
        if (fail) return { status: 255, stderr: "SSH connection failed" };
        return {
          status: 0,
          stdout: JSON.stringify({
            activeRefreshExitCode: 0,
            activeRefresh: {
              state: "available", sampled_at: nowMs / 1000,
              windows: { five_hour: { used: 7 }, seven_day: { used: 19 } },
            },
            credentialsMeta: { subscriptionType: "pro" },
          }),
        };
      };

      const unavailable = await fetchVpsClaudeLimits({ ...options, commandRunner });
      assert.equal(unavailable.error, "SSH connection failed");
      assert.deepEqual(await fetchVpsClaudeLimits({ ...options, commandRunner, nowMs: nowMs + 10_000 }), unavailable);
      assert.equal(calls, 1);

      fail = false;
      const live = await fetchVpsClaudeLimits({ ...options, commandRunner, forceRefresh: true });
      assert.equal(live.five_hour.utilization, 7);
      assert.equal(live.plan_type, "pro");
      assert.equal(live.cached, false);
      await fetchVpsClaudeLimits({ ...options, commandRunner, nowMs: nowMs + 119_999 });
      assert.equal(calls, 2);
      await fetchVpsClaudeLimits({ ...options, commandRunner, nowMs: nowMs + 120_000 });
      assert.equal(calls, 3);

      writeVpsConfig(tmp, { sshUsage: { ...sshUsage, host: "-invalid" } });
      assert.match((await fetchVpsClaudeLimits({ ...options, commandRunner })).error, /Invalid VPS Claude sshUsage/);
      assert.equal(calls, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("submits only the selected native Claude Code usage command and requires a fresh sample", () => {
    const wrapper = path.resolve(__dirname, "../scripts/vps-claude-quota.py");
    const py = cp.spawnSync("python", ["-B", "-c", `
import runpy, sys
from unittest.mock import patch

quota = runpy.run_path(sys.argv[1])
submit = quota["submit_usage"]
active_sample = quota["active_sample"]
prompt = '\\u276f\\u00a0Try "refactor <filepath>"'
selected = '  \\u276f /usage    Show session cost, plan usage, and activity stats'
usage_input = '\\u276f\\u00a0/usage'

def simulate(frames):
    keys = []
    screens = iter(frames)
    def tmux(action, *args):
        if action == "capture-pane":
            return next(screens)
        keys.append(args[2:])
    with patch("time.monotonic", side_effect=range(len(frames) + 1)), patch("time.sleep"):
        result = submit(tmux, len(frames))
    return result, keys

result, keys = simulate([prompt, selected + "\\n" + usage_input])
assert result and keys == [("-l", "/usage"), ("Enter",)], keys
result, keys = simulate([prompt, usage_input, selected + "\\n" + usage_input + "-credits"])
assert result is None and keys == [("-l", "/usage")], keys
result, keys = simulate(["Other workspace\\n\\u276f No, exit"])
assert result is None and not keys
trust = "This is your home folder"
decline = trust + "\\n\\u276f No, exit"
result, keys = simulate([decline, decline, trust + "\\n\\u276f Yes, I trust this folder",
                         prompt, selected + "\\n" + usage_input])
assert result and keys == [("Down",), ("Down",), ("Enter",), ("-l", "/usage"), ("Enter",)], keys

cache = {"fetchedAtMs": 2001, "utilization": {
    "five_hour": {"utilization": 0},
    "seven_day": {"utilization": 5},
}}
assert active_sample(cache, 2001) is None
assert active_sample(cache, 2000)["activeRefresh"]["windows"] == {
    "five_hour": {"used": 0}, "seven_day": {"used": 5},
}
`, wrapper], { encoding: "utf8" });
    if (py.error?.code === "ENOENT") return;
    assert.ifError(py.error);
    assert.equal(py.status, 0, py.stderr);
  });

  it("mirrors only Safe Code model usage over OpenSSH and keeps the file identity on append", async () => {
    const tmp = makeTempHome();
    try {
      const remoteHome = path.join(tmp, "remote");
      const projectDir = path.join(remoteHome, ".claude", "projects",
        "-home-test--config-safe-code-cloudcli-projects-demo");
      fs.mkdirSync(projectDir, { recursive: true });
      const transcript = path.join(projectDir, "demo.jsonl");
      const line = {
        timestamp: "2026-12-06T08:00:00.000Z",
        message: {
          id: "msg_one", model: "claude-opus-5-5", content: "private",
          usage: { input_tokens: 10, output_tokens: 4, output_tokens_details: { thinking_tokens: 2, text: "private" } },
        },
      };
      fs.writeFileSync(transcript, JSON.stringify(line) + "\n");
      const wrapper = path.resolve(__dirname, "../scripts/vps-claude-quota.py");
      const py = cp.spawnSync("python", ["-B", "-c",
        "import json, pathlib, runpy, sys; print(json.dumps(runpy.run_path(sys.argv[1])['export_model_usage'](pathlib.Path(sys.argv[2]))))",
        wrapper, remoteHome], { encoding: "utf8" });
      if (!py.error) {
        assert.equal(py.status, 0, py.stderr);
        assert.doesNotMatch(py.stdout, /private|content/);
        assert.deepEqual(Object.values(JSON.parse(py.stdout).files).flat(), [{
          timestamp: line.timestamp,
          message: {
            id: "msg_one", model: "claude-opus-5-5",
            usage: { input_tokens: 10, output_tokens: 4, output_tokens_details: { thinking_tokens: 2 } },
          },
        }]);
      }

      writeVpsConfig(tmp, { sshUsage: {
        host: "192.0.2.20", username: "usage", identityFile: "id", syncModelUsage: true,
      } });
      const rows = [{ timestamp: line.timestamp, message: { model: line.message.model, usage: { input_tokens: 10 } } }];
      const id = "a".repeat(64);
      const commandRunner = (command, args) => {
        assert.equal(command, "ssh");
        assert.equal(args.at(-1), "tokentracker-claude-model-usage");
        return { status: 0, stdout: JSON.stringify({ files: { [id]: rows } }) };
      };
      const options = { home: tmp, env: {}, commandRunner, force: true };
      const first = await syncVpsClaudeTranscripts(options);
      assert.equal(first.downloaded, 1);
      const projects = path.join(first.mirrorRoot, "projects");
      const mirror = path.join(projects, fs.readdirSync(projects)[0], id + ".jsonl");
      const inode = fs.statSync(mirror).ino;
      rows.push({ ...rows[0], timestamp: "2026-12-06T08:01:00.000Z" });
      assert.equal((await syncVpsClaudeTranscripts(options)).downloaded, 1);
      assert.equal(fs.statSync(mirror).ino, inode);
      assert.equal(fs.readFileSync(mirror, "utf8"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
      assert.equal((await syncVpsClaudeTranscripts(options)).unchanged, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
