const { createHash, createHmac, randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");

const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const ACCOUNT_KEY = randomBytes(32);
const STALE_AFTER_MS = 15 * 60 * 1000;
const UNKNOWN_RESET_MAX_AGE_MS = 60 * 60 * 1000;
const LATEST_WINDOWS_SQL = `
  WITH latest AS (
    SELECT scope, minutes, MAX(bucket) AS bucket
    FROM history_points WHERE minutes IN (300, 10080)
    GROUP BY scope, minutes
  )
  SELECT hex(meta.salt) AS salt, hex(point.scope) AS scope,
         point.minutes, point.observed, point.reset, point.used
  FROM history_meta AS meta
  LEFT JOIN latest ON 1 = 1
  LEFT JOIN history_points AS point USING (scope, minutes, bucket)
  WHERE meta.id = 1
`;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function accountIdentity(auth) {
  const tokens = auth?.tokens;
  if (!tokens) return null;
  const claims = [tokens.id_token, tokens.access_token].map((token) => {
    const payload = text(token).split(".")[1];
    return payload ? parseJson(Buffer.from(payload, "base64url").toString("utf8")) : null;
  });
  function claim(field, namespace) {
    for (const payload of claims) {
      const value = text(namespace ? payload?.[namespace]?.[field] : payload?.[field]);
      if (value) return value;
    }
    return "";
  }
  // Codex++ native_auth::account_scope identifies both a person and a workspace.
  const workspace = text(tokens.account_id) || claim("chatgpt_account_id", OPENAI_AUTH_CLAIM);
  const subject = claim("sub") || claim("chatgpt_user_id", OPENAI_AUTH_CLAIM);
  if (!workspace || !subject) return null;
  const issuer = claim("iss") || "https://auth.openai.com";
  const plan = claim("chatgpt_plan_type", OPENAI_AUTH_CLAIM);
  return { scope: `${issuer}|${subject}|${workspace}`, plan: /^[a-z0-9_-]{1,32}$/i.test(plan) ? plan : null };
}

function savedAccounts(gateway) {
  const accounts = new Map();
  const providers = Array.isArray(gateway?.providers) ? gateway.providers : [];
  for (const provider of providers) {
    const relay = provider?.relay;
    if (relay?.relayMode !== "official" || relay.protocol !== "responses" || relay.officialMixApiKey) continue;
    const hasKey = (Array.isArray(relay.apiKeys) ? relay.apiKeys : []).some((key) => text(key?.apiKey));
    if (text(relay.upstreamBaseUrl) && (relay.noAuth || hasKey)) continue;
    // The primary login lives on the relay, with further logins in its account pool.
    const members = Array.isArray(relay.accounts) ? relay.accounts : [];
    for (const member of [relay, ...members]) {
      const auth = parseJson(member?.authContents);
      if (!text(auth?.tokens?.access_token)) continue;
      const identity = accountIdentity(auth);
      if (identity && !accounts.has(identity.scope)) accounts.set(identity.scope, identity);
    }
  }
  return [...accounts.values()];
}

function historyScope(salt, scope) {
  // Codex++ quota_history::fingerprint hashes three length-prefixed byte strings.
  const hash = createHash("sha256");
  for (const bytes of [Buffer.from(salt, "hex"), Buffer.from("official"), Buffer.from(scope)]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return hash.digest("hex").toUpperCase();
}

function isUsableReading(row, nowMs) {
  if (!Number.isFinite(row.used) || row.used < 0 || row.used > 100) return false;
  if (!Number.isSafeInteger(row.observed) || row.observed <= 0 || row.observed > nowMs) return false;
  return row.reset == null
    ? nowMs - row.observed <= UNKNOWN_RESET_MAX_AGE_MS
    : Number.isSafeInteger(row.reset) && row.reset > nowMs;
}

async function readCodexPlusLimits({ home = os.homedir(), env = process.env, nowMs } = {}, currentAuth) {
  const stateDir = text(env?.CODEX_PLUS_STATE_DIR) || path.join(home, ".codex-session-delete");
  let gateway;
  try {
    gateway = parseJson(await readFile(path.join(stateDir, "gateway.json"), "utf8"));
  } catch {
    return [];
  }
  const accounts = savedAccounts(gateway);
  if (accounts.length === 0) return [];

  const rows = await readSqliteJsonRowsAsync(path.join(stateDir, "gateway-quota-history.sqlite3"), LATEST_WINDOWS_SQL, {
    label: "Codex++ quota history",
    readOnly: true,
    timeout: 1000,
    env,
  });
  nowMs ??= Date.now();
  const salt = rows[0]?.salt;
  const byScope = new Map();
  for (const row of rows) {
    if (!isUsableReading(row, nowMs)) continue;
    if (!byScope.has(row.scope)) byScope.set(row.scope, []);
    byScope.get(row.scope).push(row);
  }
  const currentScope = accountIdentity(currentAuth)?.scope;
  return accounts.map(({ scope, plan }) => {
    const observations = salt ? byScope.get(historyScope(salt, scope)) || [] : [];
    const account = {
      id: createHmac("sha256", ACCOUNT_KEY).update(scope).digest("hex").slice(0, 24),
      matches_local: scope === currentScope,
      configured: true,
      plan_type: plan,
    };
    for (const row of observations) {
      account[row.minutes === 300 ? "primary_window" : "secondary_window"] = {
        used_percent: row.used,
        reset_at: row.reset == null ? null : Math.floor(row.reset / 1000),
        limit_window_seconds: row.minutes * 60,
      };
    }
    if (observations.length > 0) {
      const oldest = Math.min(...observations.map((row) => row.observed));
      account.cached = true;
      account.cached_at = new Date(oldest).toISOString();
      account.stale = nowMs - oldest > STALE_AFTER_MS;
    }
    return account;
  });
}

module.exports = { readCodexPlusLimits };
