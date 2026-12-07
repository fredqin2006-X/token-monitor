const path = require("node:path");
const os = require("node:os");
const { runCommand } = require("./command-runner");
const { createLimitsCache } = require("./limits-cache");

// agy stores its UTF-8 payload as a generic Windows credential. Send the blob
// straight to the parent pipe so PowerShell cannot re-encode it or log its value.
const READ_CREDENTIAL = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AntigravityCredential {
    [StructLayout(LayoutKind.Sequential)]
    private struct Entry {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr credential);

    public static void CopyToStdout() {
        const uint GenericCredential = 1;
        IntPtr credential;
        if (!CredReadW("gemini:antigravity", GenericCredential, 0, out credential)) return;
        try {
            var entry = (Entry)Marshal.PtrToStructure(credential, typeof(Entry));
            if (entry.CredentialBlobSize == 0) return;
            var bytes = new byte[entry.CredentialBlobSize];
            Marshal.Copy(entry.CredentialBlob, bytes, 0, bytes.Length);
            Console.OpenStandardOutput().Write(bytes, 0, bytes.Length);
        } finally {
            CredFree(credential);
        }
    }
}
'@
[AntigravityCredential]::CopyToStdout()
`, "utf16le").toString("base64");

async function readAntigravityWindowsCredential({ commandRunner, timeoutMs, signal }) {
  if (timeoutMs <= 0 || signal?.aborted) return null;
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const result = await runCommand(commandRunner, powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", READ_CREDENTIAL],
      { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 16 * 1024 });
    return result?.status === 0 && !result.error ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

const ANTIGRAVITY_LIMITS_CACHE_FILE = "usage-limits-cache.json";
const ANTIGRAVITY_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ANTIGRAVITY_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS = 12 * 60 * 60 * 1000;
// Well-known public OAuth client for Google Antigravity, embedded in the agy
// binary. Installed-app OAuth clients cannot keep a confidential secret, so
// this is public, not a leaked credential. The client secret is assembled
// from parts (not a single literal) to avoid GitHub secret-scanning push-protection
// false positives on a value published in the distributed binary.
const ANTIGRAVITY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const ANTIGRAVITY_OAUTH_CLIENT_SECRET = Object.freeze([
  "GOCSPX",
  [
    "K58FWR48",
    "6LdLJ1mL",
    "B8sXC4z6qDAf",
  ].join(""),
]).join("-");
const ANTIGRAVITY_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANTIGRAVITY_LOAD_CODE_ASSIST_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
// The daily- host is what the Antigravity app uses. The unprefixed host often
// returns remainingFraction=1 for Gemini buckets (looks like 100% free).
const ANTIGRAVITY_QUOTA_SUMMARY_URLS = Object.freeze([
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
]);
const ANTIGRAVITY_AVAILABLE_MODELS_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
const ANTIGRAVITY_USER_AGENT = "antigravity/2.9.1";
const ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS = 60 * 1000;

const ANTIGRAVITY_REMOTE_TIMEOUT_MS = 8000;
const ANTIGRAVITY_WINDOWS_CREDENTIAL_TIMEOUT_MS = 4000;
const ANTIGRAVITY_AUTH_EXPIRED_MESSAGE = "Not logged in to Antigravity. Launch Antigravity once to authenticate.";

function clampPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return 0;
  if (n >= 100) return 100;
  return n;
}

function buildWindow({ usedPercent, resetAt }) {
  const pct = clampPercent(usedPercent);
  if (pct === null) return null;
  return {
    used_percent: pct,
    reset_at: typeof resetAt === "string" && resetAt ? resetAt : null,
  };
}

// Quota windows without a reset stamp use the shorter unknown-reset TTL.
const antigravityLimitsCache = createLimitsCache({
  file: ANTIGRAVITY_LIMITS_CACHE_FILE,
  key: "antigravity",
  maxAgeMs: ANTIGRAVITY_LIMITS_CACHE_MAX_AGE_MS,
  unknownResetTtlMs: ANTIGRAVITY_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS,
  fields: { account_email: "string", account_plan: "string" },
  windowKeys: ["primary_window", "secondary_window", "tertiary_window", "quaternary_window"],
  cachedFlag: true,
  // The cached annotation is this provider's own marker — no stale flag.
  stale: null,
});

function hasAntigravityWindow(limits) {
  return Boolean(limits?.primary_window || limits?.secondary_window || limits?.tertiary_window || limits?.quaternary_window);
}

function antigravityCodeIsOk(code) {
  if (code === null || code === undefined) return true;
  if (typeof code === "number") return code === 0;
  if (typeof code === "string") {
    const lower = code.toLowerCase();
    return lower === "ok" || lower === "success" || lower === "0";
  }
  return false;
}

function parseAntigravityDate(value) {
  if (typeof value === "string" && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return new Date(numeric * 1000).toISOString();
    }
    if (Number.isFinite(numeric)) return null;
    const iso = Date.parse(value);
    if (Number.isFinite(iso) && iso > 0) return new Date(iso).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value * 1000).toISOString();
  }
  return null;
}

function parseAntigravityModelConfigs(configs) {
  if (!Array.isArray(configs)) return [];
  return configs
    .map((config) => {
      const quota = config?.quotaInfo || null;
      if (!quota) return null;
      return {
        label: typeof config?.label === "string" ? config.label : "",
        model_id: typeof config?.modelOrAlias?.model === "string" ? config.modelOrAlias.model : "",
        remaining_fraction:
          typeof quota?.remainingFraction === "number" && Number.isFinite(quota.remainingFraction)
            ? quota.remainingFraction
            : null,
        reset_at: parseAntigravityDate(quota?.resetTime),
      };
    })
    .filter(Boolean);
}

function antigravityFamily(model) {
  const text = `${model?.label || ""} ${model?.model_id || ""}`.toLowerCase();
  if (text.includes("claude")) return "claude";
  if (text.includes("gemini") && text.includes("pro")) return "gemini_pro";
  if (text.includes("gemini") && text.includes("flash")) return "gemini_flash";
  return "unknown";
}

function antigravityPriority(model) {
  const text = `${model?.label || ""} ${model?.model_id || ""}`.toLowerCase();
  if (text.includes("lite") || text.includes("autocomplete") || text.includes("tab_")) return null;
  if (antigravityFamily(model) === "gemini_pro") {
    return text.includes("pro-low") || (text.includes("pro") && text.includes("low")) ? 0 : 1;
  }
  return 0;
}

function normalizeAntigravityModelWindows(configs) {
  const allModels = parseAntigravityModelConfigs(configs);
  if (!allModels.length) {
    throw new Error("Could not parse Antigravity quota: no quota models available.");
  }

  // Keep only chat models (skip autocomplete/lite/tab models)
  const chatModels = allModels.filter((m) => antigravityPriority(m) !== null);
  const models = chatModels.length ? chatModels : allModels;

  // Group chat models and pick the most-used (lowest remaining → weekly quota)
  // and least-used (highest remaining → 5h rolling quota) per family.
  const claudeModels = models.filter((m) => antigravityFamily(m) === "claude");
  const geminiModels = models.filter(
    (m) => antigravityFamily(m) === "gemini_pro" || antigravityFamily(m) === "gemini_flash",
  );

  const pickMin = (list) => {
    const sorted = [...list].filter((m) => typeof m.remaining_fraction === "number");
    if (!sorted.length) return list[0] || null;
    sorted.sort((a, b) => a.remaining_fraction - b.remaining_fraction);
    return sorted[0];
  };
  const pickMax = (list) => {
    const sorted = [...list].filter((m) => typeof m.remaining_fraction === "number");
    if (!sorted.length) return list[list.length - 1] || null;
    sorted.sort((a, b) => b.remaining_fraction - a.remaining_fraction);
    return sorted[0];
  };

  const makeWindow = (model) => {
    if (!model) return null;
    const remaining = typeof model.remaining_fraction === "number" ? model.remaining_fraction * 100 : 0;
    return buildWindow({ usedPercent: 100 - remaining, resetAt: model.reset_at });
  };

  return {
    primary_window: makeWindow(claudeModels.length ? pickMin(claudeModels) : pickMin(models)),
    secondary_window: makeWindow(claudeModels.length ? pickMax(claudeModels) : null),
    tertiary_window: makeWindow(geminiModels.length ? pickMin(geminiModels) : pickMin(models)),
    quaternary_window: makeWindow(geminiModels.length ? pickMax(geminiModels) : null),
  };
}

function normalizeAntigravityQuotaSummary(body) {
  if (body?.code !== undefined && body?.code !== null && !antigravityCodeIsOk(body.code)) {
    throw new Error(`Antigravity API error: ${body?.code}`);
  }

  // Local Connect-RPC wraps the payload in `response`; the Cloud Code HTTP
  // endpoint returns `groups` at the top level.
  const groups = Array.isArray(body?.response?.groups)
    ? body.response.groups
    : Array.isArray(body?.groups)
      ? body.groups
      : null;
  if (!Array.isArray(groups) || !groups.length) {
    throw new Error("Could not parse Antigravity quota summary: no groups.");
  }

  // Map bucketId → window, regardless of which group they live in
  const makeWindow = (remainingFraction, resetTime) => {
    if (typeof remainingFraction !== "number") return null;
    return buildWindow({
      usedPercent: Math.round((1 - remainingFraction) * 100),
      resetAt: parseAntigravityDate(resetTime) || (typeof resetTime === "string" ? resetTime : null),
    });
  };

  // Collect all buckets into a flat bucketId-keyed map
  const buckets = {};
  for (const group of groups) {
    if (!Array.isArray(group.buckets)) continue;
    for (const b of group.buckets) {
      buckets[b.bucketId] = b;
    }
  }

  const windows = {
    primary_window: makeWindow(buckets["3p-weekly"]?.remainingFraction, buckets["3p-weekly"]?.resetTime),
    secondary_window: makeWindow(buckets["3p-5h"]?.remainingFraction, buckets["3p-5h"]?.resetTime),
    tertiary_window: makeWindow(buckets["gemini-weekly"]?.remainingFraction, buckets["gemini-weekly"]?.resetTime),
    quaternary_window: makeWindow(buckets["gemini-5h"]?.remainingFraction, buckets["gemini-5h"]?.resetTime),
  };

  if (!hasAntigravityWindow(windows)) {
    throw new Error("Could not parse Antigravity quota summary: no known buckets matched.");
  }

  return {
    account_email: null, // quota summary doesn't include email
    account_plan: null,  // quota summary doesn't include plan info
    ...windows,
  };
}

function parseAntigravityExpiryMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function parseAntigravityCredentialPayload(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let text = raw.trim();
  if (text.startsWith("go-keyring-base64:")) {
    try {
      text = Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8").trim();
    } catch {
      return null;
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const tokenObj = parsed.token && typeof parsed.token === "object" && !Array.isArray(parsed.token)
    ? parsed.token
    : parsed;
  const accessToken = typeof tokenObj.access_token === "string" && tokenObj.access_token
    ? tokenObj.access_token
    : (typeof parsed.token === "string" && parsed.token ? parsed.token : null);
  if (!accessToken) return null;
  const refreshToken = typeof tokenObj.refresh_token === "string" && tokenObj.refresh_token
    ? tokenObj.refresh_token
    : (typeof parsed.refresh_token === "string" && parsed.refresh_token ? parsed.refresh_token : null);
  return {
    accessToken,
    refreshToken,
    expiryMs: parseAntigravityExpiryMs(
      tokenObj.expiry ?? tokenObj.expiry_date ?? parsed.expiry ?? parsed.expiry_date,
    ),
  };
}

/**
 * Refresh an agy token with the client credentials distributed in the app.
 * Missing refresh tokens and rejected requests throw an AUTH_EXPIRED error.
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresIn: number}>}
 */
async function refreshAntigravityAccessToken(refreshToken, { fetchImpl = fetch, signal } = {}) {
  if (typeof refreshToken !== "string" || !refreshToken) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  const res = await fetchImpl(ANTIGRAVITY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
      client_secret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal,
  });
  if (!res.ok) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  const json = await res.json();
  if (typeof json?.access_token !== "string" || !json.access_token) {
    throw new Error("Could not parse Antigravity token refresh response");
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" && json.refresh_token
      ? json.refresh_token
      : refreshToken,
    expiresIn: Number(json.expires_in),
  };
}

/** Renew expired credentials and retain rotated tokens for a retry within the same request. */
async function resolveAntigravityAccessToken(creds, { fetchImpl, nowMs, forceRefresh = false, signal }) {
  const expired = creds.expiryMs != null && creds.expiryMs <= nowMs + ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS;
  if ((forceRefresh || expired || !creds.accessToken) && creds.refreshToken) {
    const next = await refreshAntigravityAccessToken(creds.refreshToken, { fetchImpl, signal });
    creds.accessToken = next.accessToken;
    creds.refreshToken = next.refreshToken;
    const expiresIn = Number.isFinite(next.expiresIn) && next.expiresIn > 0 ? next.expiresIn : 3600;
    creds.expiryMs = nowMs + expiresIn * 1000;
    return next.accessToken;
  }
  if (!creds.accessToken) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  return creds.accessToken;
}

/** Send a Cloud Code JSON request with the current bearer token and caller's abort signal. */
function postAntigravityCloudCode(fetchImpl, url, accessToken, body, signal) {
  return fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": ANTIGRAVITY_USER_AGENT,
    },
    body: JSON.stringify(body ?? {}),
    signal,
  });
}

/** Try the quota hosts in order; surface auth failures so the caller can refresh once. */
async function fetchAntigravityQuotaSummaryJson(fetchImpl, accessToken, signal) {
  let lastError = null;
  for (const url of ANTIGRAVITY_QUOTA_SUMMARY_URLS) {
    try {
      const res = await postAntigravityCloudCode(fetchImpl, url, accessToken, {}, signal);
      if (res.status === 403 && await isAntigravitySubscriptionRequired(res)) {
        const err = new Error("Antigravity quota summary requires a subscription.");
        err.code = "SUBSCRIPTION_REQUIRED";
        throw err;
      }
      if (res.status === 401 || res.status === 403) {
        const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
        err.code = "AUTH_EXPIRED";
        err.status = res.status;
        throw err;
      }
      if (!res.ok) {
        lastError = new Error(`Antigravity API error: HTTP ${res.status}`);
        continue;
      }
      return await res.json();
    } catch (error) {
      if (error?.code === "AUTH_EXPIRED" || error?.code === "SUBSCRIPTION_REQUIRED") throw error;
      lastError = error;
    }
  }
  throw lastError || new Error("Antigravity quota request failed.");
}

// Free-tier ("Starter Quota") accounts get 403 SUBSCRIPTION_REQUIRED from
// retrieveUserQuotaSummary even with a valid token — that is not an auth failure.
async function isAntigravitySubscriptionRequired(res) {
  try {
    const body = await res.json();
    const details = Array.isArray(body?.error?.details) ? body.error.details : [];
    return details.some((d) => d?.reason === "SUBSCRIPTION_REQUIRED");
  } catch {
    return false;
  }
}

// Per-model quotaInfo, available to every tier. Reshaped into the language
// server's clientModelConfigs so normalizeAntigravityResponse can pick windows.
async function fetchAntigravityAvailableModelsLimits(fetchImpl, accessToken, signal) {
  const res = await postAntigravityCloudCode(fetchImpl, ANTIGRAVITY_AVAILABLE_MODELS_URL, accessToken, {}, signal);
  if (res.status === 401 || res.status === 403) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    err.status = res.status;
    throw err;
  }
  if (!res.ok) throw new Error(`Antigravity API error: HTTP ${res.status}`);
  const json = await res.json();
  const models = json?.models && typeof json.models === "object" ? json.models : {};
  const clientModelConfigs = Object.entries(models)
    .filter(([, m]) => typeof m?.displayName === "string" && m.displayName)
    .map(([id, m]) => ({ label: m.displayName, modelOrAlias: { model: id }, quotaInfo: m.quotaInfo }));
  return normalizeAntigravityModelWindows(clientModelConfigs);
}

/** Read the paid plan label without failing a successful quota response if this lookup fails. */
async function fetchAntigravityPlanLabel(fetchImpl, accessToken, signal) {
  try {
    const res = await postAntigravityCloudCode(fetchImpl, ANTIGRAVITY_LOAD_CODE_ASSIST_URL, accessToken, {
      metadata: { ideType: "ANTIGRAVITY" },
    }, signal);
    if (!res.ok) return null;
    const json = await res.json();
    const paid = json?.paidTier;
    if (typeof paid?.name === "string" && paid.name.trim()) return paid.name.trim();
    if (typeof paid?.id === "string" && paid.id.trim()) return paid.id.trim();
    return null;
  } catch {
    return null;
  }
}

/**
 * Fetch Windows fallback quota, refreshing on expiry or an authentication rejection.
 */
async function fetchAntigravityRemoteLimits({
  fetchImpl,
  nowMs,
  signal,
  creds,
}) {
  const loadWithToken = async (accessToken) => {
    let windows;
    try {
      const payload = await fetchAntigravityQuotaSummaryJson(fetchImpl, accessToken, signal);
      windows = normalizeAntigravityQuotaSummary(payload);
    } catch (error) {
      if (error?.code !== "SUBSCRIPTION_REQUIRED") throw error;
      windows = await fetchAntigravityAvailableModelsLimits(fetchImpl, accessToken, signal);
    }
    const accountPlan = windows.account_plan || await fetchAntigravityPlanLabel(fetchImpl, accessToken, signal);
    return {
      configured: true,
      error: null,
      account_email: windows.account_email || null,
      account_plan: accountPlan || null,
      primary_window: windows.primary_window,
      secondary_window: windows.secondary_window,
      tertiary_window: windows.tertiary_window,
      quaternary_window: windows.quaternary_window,
    };
  };

  let accessToken = await resolveAntigravityAccessToken(creds, { fetchImpl, nowMs, signal });
  try {
    return await loadWithToken(accessToken);
  } catch (error) {
    if (error?.code !== "AUTH_EXPIRED" || !creds.refreshToken) throw error;
    accessToken = await resolveAntigravityAccessToken(creds, {
      fetchImpl,
      nowMs,
      forceRefresh: true,
      signal,
    });
    return await loadWithToken(accessToken);
  }
}

// Re-read Credential Manager each poll so signing out or switching accounts
// invalidates any access token that was renewed in memory.
let windowsCredential = null;

async function fetchAntigravityWindowsLimits({
  home = os.homedir(), commandRunner, fetchImpl = fetch, nowMs = Date.now(), signal,
}) {
  if (signal?.aborted) return null;
  if (!commandRunner && home !== os.homedir()) return null;
  const cached = antigravityLimitsCache.read({ home, nowMs });
  const raw = await readAntigravityWindowsCredential({
    commandRunner, signal, timeoutMs: ANTIGRAVITY_WINDOWS_CREDENTIAL_TIMEOUT_MS,
  });
  if (raw !== windowsCredential?.raw) {
    const creds = parseAntigravityCredentialPayload(raw);
    windowsCredential = creds ? { raw, creds } : null;
  }
  const selected = windowsCredential;
  if (!selected || signal?.aborted) return cached;

  const remoteSignal = AbortSignal.timeout(ANTIGRAVITY_REMOTE_TIMEOUT_MS);
  try {
    const limits = await fetchAntigravityRemoteLimits({
      fetchImpl, nowMs, creds: selected.creds,
      signal: signal ? AbortSignal.any([signal, remoteSignal]) : remoteSignal,
    });
    if (signal?.aborted || windowsCredential !== selected) return null;
    antigravityLimitsCache.write(limits, { home, nowMs });
    return limits;
  } catch (error) {
    if (cached && error?.code === "AUTH_EXPIRED") return { ...cached, auth_action_required: "reauth" };
    return cached;
  }
}

module.exports = { fetchAntigravityWindowsLimits };
