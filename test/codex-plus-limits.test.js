const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { it } = require("node:test");
const { readCodexPlusLimits } = require("../src/lib/codex-plus-limits");
const { getUsageLimits, resetUsageLimitsCache, USAGE_LIMITS_PROVIDER_IDS } = require("./helpers/usage-limits");

const sqlite = process.getBuiltinModule?.("node:sqlite");

function authFor(subject, plan) {
  const claims = Buffer.from(JSON.stringify({
    sub: subject,
    "https://api.openai.com/auth": { chatgpt_plan_type: plan },
  })).toString("base64url");
  return {
    tokens: { id_token: `header.${claims}.signature`, access_token: "fake-access", account_id: "shared-workspace" },
  };
}

function observationScope(subject) {
  const hash = createHash("sha256");
  for (const value of ["test-salt", "official", `https://auth.openai.com|${subject}|shared-workspace`]) {
    hash.update(Buffer.from([Buffer.byteLength(value), 0, 0, 0, 0, 0, 0, 0])).update(value);
  }
  return hash.digest();
}

it("separates pooled Codex++ accounts and hides their readings from legacy API clients", {
  skip: !sqlite,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-codex-plus-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.after(resetUsageLimitsCache);
  const root = path.join(home, "gateway");
  fs.mkdirSync(root);
  const alice = authFor("alice", "plus");
  const bob = authFor("bob", "prolite");
  const relay = {
    relayMode: "official",
    protocol: "responses",
    authContents: JSON.stringify(alice),
    accounts: [{ authContents: JSON.stringify(bob) }],
  };
  fs.writeFileSync(path.join(root, "gateway.json"), JSON.stringify({
    providers: [{ relay }, { relay: { ...relay, accounts: [] } }],
  }));

  const nowMs = Date.UTC(2026, 11, 7);
  const db = new sqlite.DatabaseSync(path.join(root, "gateway-quota-history.sqlite3"));
  db.exec(`
    CREATE TABLE history_meta (id INTEGER PRIMARY KEY, salt BLOB);
    CREATE TABLE history_points (
      scope BLOB, minutes INTEGER, bucket INTEGER, observed INTEGER, reset INTEGER, used REAL,
      PRIMARY KEY (scope, minutes, bucket)
    );
  `);
  db.prepare("INSERT INTO history_meta VALUES (1, ?)").run(Buffer.from("test-salt"));
  const insert = db.prepare("INSERT INTO history_points VALUES (?, ?, ?, ?, ?, ?)");
  insert.run(observationScope("alice"), 300, 1, nowMs - 2000, nowMs + 36_000, 99);
  insert.run(observationScope("alice"), 300, 2, nowMs - 1000, nowMs + 36_000, 26);
  insert.run(observationScope("bob"), 10_080, 1, nowMs - 1000, nowMs + 72_000, 71);
  insert.run(observationScope("bob"), 300, 1, nowMs - 2000, nowMs - 500, 93);
  db.close();

  const options = {
    home,
    env: { CODEX_PLUS_STATE_DIR: root },
    nowMs,
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "codex"),
  };
  const accounts = await readCodexPlusLimits(options, alice);
  assert.equal(accounts.length, 2);
  assert.notEqual(accounts[0].id, accounts[1].id);
  assert.equal(accounts[0].matches_local, true);
  assert.equal(accounts[0].primary_window.used_percent, 26);
  assert.equal(accounts[0].primary_window.reset_at, (nowMs + 36_000) / 1000);
  assert.equal(accounts[1].matches_local, false);
  assert.equal(accounts[1].primary_window, undefined);
  assert.equal(accounts[1].secondary_window.used_percent, 71);
  assert.equal(accounts[1].cached, true);
  assert.doesNotMatch(JSON.stringify(accounts), /fake-access|shared-workspace|alice|bob/);

  const authorized = await getUsageLimits({ ...options, allowCodexPlus: true });
  assert.equal(authorized.codex.accounts.length, 2);
  assert.equal(authorized.codex.accounts[1].plan_label, "Pro Lite");
  const legacy = await getUsageLimits(options);
  assert.equal(legacy.codex.accounts, undefined);
});
