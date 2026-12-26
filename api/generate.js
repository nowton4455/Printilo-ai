// Printilo AI design proxy — Gemini image models (Nano Banana first, Flash Image fallback).
// Key lives ONLY in Vercel env (GEMINI_API_KEY, or owner's "printilo" sensitive var).
// Never put it in the Shopify theme. Hardened 2026-12-24 (QA A10-A14):
//   strict origin allowlist enforced BEFORE rate-limit/upstream, malformed
//   origins rejected (never thrown), content-type/size caps, per-model +
//   total-deadline AbortController timeouts, no retry on safety blocks,
//   per-IP + global instance rate caps, concurrency guard, in-flight dedupe,
//   and a pluggable durable (Upstash/Vercel-KV REST) shared rate limit.
//
// NOTE on auth: a Shopify theme is public, so it cannot hold a secret token.
// Origin + rate caps + daily budget is the practical control here; true
// per-customer auth requires a Shopify app proxy / customer-account session.
// Origin headers can be spoofed by non-browser clients — the caps below bound
// the blast radius; they do not make this endpoint authenticated.
// P0 (2026-12-25 A-Z QA): daily budget (shared in Redis when configured,
// else in-instance), env-gated alert webhook, PRINTILO_REQUIRE_DURABLE_LIMITER
// fail-closed switch, optional HMAC session proof (PRINTILO_SESSION_SECRET;
// enforced only with PRINTILO_REQUIRE_SESSION_TOKEN=1, minted server-side by
// an app proxy — never in the theme), machine-readable error `code`s, and
// no upstream retry on safety/400/403/422/429. See README for the trade-off:
// hard fail-closed with no KV provisioned would break generation entirely,
// so enforcement is a config flip the owner makes once KV exists; until then
// /api/health reports the degraded mode loudly instead of pretending.
//
// Per-user restriction (owner order 2026-12-25, "restriction lagani user
// per"): PRINTILO_FREE_PER_IP_DAY free generations per IP per UTC day
// (default 5) + PRINTILO_COOLDOWN_SECONDS between admitted generations
// (default 20 s; a real generation usually takes longer, so legitimate
// users rarely see it — scripts hammering the endpoint do). IP is the
// only user identity available to a public theme (see auth note above);
// shared NAT shares the allowance and IP rotation is bounded by the
// hourly/global/daily caps. Only a SUCCESSFUL image burns a free try:
// admission reserves a slot (so parallel requests cannot overshoot),
// upstream failure releases/refunds it. Cross-instance enforcement needs
// the durable KV limiter, exactly like the hourly caps.
"use strict";
const crypto = require("crypto");

// Gemini image quota is PER MODEL (and per project tier): a 429 on one
// model does not mean the next model is exhausted — verified live
// 2026-12-25, nano-banana-2.1 returned 429 instantly on the production key
// while the fallback was never tried. So a 429 falls through to the next
// model, bounded to this fixed list (max 4 upstream calls, each 429 is
// fast and unbilled); only if every model 429s do we return upstream_quota.
const MODELS = [
  "gemini-nano-banana-2.1",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
  "gemini-2.5-flash-image",
];
// Exact hosts only — a wildcard *.myshopify.com would let ANY Shopify store
// spend this proxy's quota from a browser. si01hj-0k is Printilo's own store.
const EXACT_HOSTS = new Set([
  "shopprintilo.com",
  "www.shopprintilo.com",
  "si01hj-0k.myshopify.com",
]);
const MAX_BODY_BYTES = 8192;
const MAX_PROMPT = 500;
const MAX_STYLE = 80;
const WINDOW_MS = 3600e3; // 1 hour
const MAX_IMAGE_B64 = 20 * 1024 * 1024; // ~15 MB decoded ceiling
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

// Tunables (env-overridable within hard clamps; defaults are production values).
function envInt(name, def, min, max) {
  const n = parseInt(process.env[name] || "", 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
function limits() {
  return {
    perIp: envInt("PRINTILO_RATE_PER_IP_HOUR", 20, 1, 200),
    global: envInt("PRINTILO_RATE_GLOBAL_HOUR", 120, 1, 5000),
    freePerIpDay: envInt("PRINTILO_FREE_PER_IP_DAY", 5, 1, 100),
    cooldownSeconds: envInt("PRINTILO_COOLDOWN_SECONDS", 20, 0, 300),
    concurrency: envInt("PRINTILO_MAX_CONCURRENCY", 4, 1, 32),
    // Monetary hard cap (audit 2026-12-25): PRINTILO_DAILY_BUDGET is now
    // max upstream ATTEMPTS/day (not requests — one request can try up to
    // 4 models). Every attempt reserves costPerAttemptPence against
    // dailySpendCapPence BEFORE the upstream call; reservations are never
    // refunded (billing on a failed attempt is provider-dependent, so
    // spend protection assumes the worst). Defaults: 10p reserved per
    // attempt (conservative reservation, not a quoted Gemini price) and
    // a GBP 20/day cap -> effective 200 attempts/day. Raise via env only.
    dailyBudget: envInt("PRINTILO_DAILY_BUDGET", 1000, 1, 100000),
    dailySpendCapPence: envInt("PRINTILO_DAILY_SPEND_CAP_PENCE", 2000, 1, 1000000),
    costPerAttemptPence: envInt("PRINTILO_COST_PER_ATTEMPT_PENCE", 10, 1, 10000),
    maxAttemptsPerRequest: envInt("PRINTILO_MAX_ATTEMPTS_PER_REQUEST", 4, 1, 4),
    modelTimeoutMs: envInt("PRINTILO_MODEL_TIMEOUT_MS", 25000, 50, 55000),
    totalTimeoutMs: envInt("PRINTILO_TOTAL_TIMEOUT_MS", 50000, 50, 58000),
  };
}

function envFlag(name) { return /^(1|true|yes)$/i.test(String(process.env[name] || "").trim()); }
// Every error carries a stable machine-readable code (additive: the human
// `error` string and HTTP status contract are unchanged for the theme).
// Frontend rule: never auto-retry 401/403/409/413/415/422/429; 503 only
// after Retry-After. See README "Error semantics".
function fail(res, status, code, error) { return res.status(status).json({ error, code }); }

// ---- Alert webhook (env-gated, fire-and-forget) ---------------------------
// PRINTILO_ALERT_WEBHOOK_URL (https only). Payload carries NO prompt, IP,
// key or token. Deduped per event per UTC day per instance. Never blocks or
// fails a customer request: 2 s timeout, errors swallowed (status-only log).
const alertsSent = new Set();
async function alert(event, extra) {
  const url = process.env.PRINTILO_ALERT_WEBHOOK_URL || "";
  if (!url) return;
  let u; try { u = new URL(url); } catch { return; }
  if (u.protocol !== "https:") return;
  const day = new Date().toISOString().slice(0, 10);
  // extra.dedupe (e.g. order name) lets per-order automation alerts through
  // while identical repeats stay deduped for the day.
  const dedupe = event + ":" + day + ":" + ((extra && extra.dedupe) || "");
  if (alertsSent.has(dedupe)) return;
  alertsSent.add(dedupe);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "printilo-ai", event, day, ts: new Date().toISOString(), ...(extra || {}) }),
      signal: ctrl.signal,
    });
  } catch { console.error("printilo alert webhook failed", event); }
  finally { clearTimeout(timer); }
}

// ---- Signed session proof (P0-02, migration-safe) -------------------------
// Token: v1.<expUnix>.<nonce>.<base64url HMAC-SHA256(secret, v1.<exp>.<nonce>)>
// Minted ONLY server-side (Shopify app proxy / backend holding
// PRINTILO_SESSION_SECRET); the secret must never ship in the theme.
// Modes: no secret -> off (origin+caps only). Secret set, require flag off ->
// token optional but validated when presented (migration). Require flag on ->
// missing/invalid/expired -> 401; require on with NO secret -> 503 fail closed.
function mintSessionToken(secret, ttlSec) {
  const exp = Math.floor(Date.now() / 1000) + (ttlSec || 600);
  const nonce = crypto.randomBytes(12).toString("base64url");
  const base = "v1." + exp + "." + nonce;
  const sig = crypto.createHmac("sha256", secret).update(base).digest("base64url");
  return base + "." + sig;
}
function verifySessionToken(token, secret) {
  if (typeof token !== "string" || token.length > 512) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const exp = parseInt(parts[1], 10);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(exp) || exp <= now || exp > now + 3600) return false; // short-lived only
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(parts[2])) return false;
  const expected = crypto.createHmac("sha256", secret).update(parts.slice(0, 3).join(".")).digest();
  let given; try { given = Buffer.from(parts[3], "base64url"); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
function sessionMode() {
  const secret = process.env.PRINTILO_SESSION_SECRET || "";
  const required = envFlag("PRINTILO_REQUIRE_SESSION_TOKEN");
  if (required && !secret) return "misconfigured";
  if (required) return "required";
  return secret ? "optional" : "off";
}

// ---- Origin validation ----------------------------------------------------
// Returns the normalized origin string if allowed, else null. Never throws.
// Allowed (exact hosts only): https://shopprintilo.com,
//          https://www.shopprintilo.com, https://si01hj-0k.myshopify.com
//          (Printilo's own store — any other *.myshopify.com is rejected).
function allowedOrigin(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 253) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password || u.port) return null;
  if (u.pathname !== "/" && u.pathname !== "") return null;
  if (u.search || u.hash) return null;
  // The header must be exactly the serialized origin (no trailing junk/path).
  if (raw !== u.origin) return null;
  const host = u.hostname.toLowerCase();
  return EXACT_HOSTS.has(host) ? u.origin : null;
}

// ---- In-instance state (best-effort; see durable limiter below) -----------
const ipHits = new Map(); // ip -> [timestamps]
let globalHits = []; // [timestamps]
let inFlight = 0;
const inFlightKeys = new Set(); // dedupe: sha256(ip|prompt|style)
let dailyState = { day: "", count: 0 }; // in-instance daily budget (UTC)
const ipDaily = new Map(); // ip -> {day, count, reserved} free-per-day
const ipLastAdmitted = new Map(); // ip -> ms timestamp, for cooldown
function utcDay() { return new Date().toISOString().slice(0, 10); }
function secondsToUtcMidnight() {
  const now = new Date();
  const mid = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60, Math.ceil((mid - now.getTime()) / 1000));
}
// Peek only; caller increments after rate admission so a rate-limited
// request does not burn budget.
function effectiveAttemptCap(lim) {
  return Math.max(0, Math.min(lim.dailyBudget,
    Math.floor(lim.dailySpendCapPence / lim.costPerAttemptPence)));
}
function dailyBudgetPeek(lim) {
  if (dailyState.day !== utcDay()) dailyState = { day: utcDay(), count: 0 };
  return dailyState.count >= effectiveAttemptCap(lim);
}
// Reserve ONE upstream attempt (in-instance, synchronous = atomic here).
// Returns the new daily attempt count, or null if the hard cap is hit.
function reserveAttemptInstance(lim) {
  if (dailyState.day !== utcDay()) dailyState = { day: utcDay(), count: 0 };
  if (dailyState.count >= effectiveAttemptCap(lim)) return null;
  dailyState.count += 1;
  return dailyState.count;
}

function prune(now) {
  globalHits = globalHits.filter(t => now - t < WINDOW_MS);
  if (ipHits.size > 5000) { // bound memory under IP churn
    for (const [ip, ts] of ipHits) {
      const kept = ts.filter(t => now - t < WINDOW_MS);
      if (kept.length) ipHits.set(ip, kept); else ipHits.delete(ip);
    }
  }
  if (ipDaily.size > 5000) {
    for (const [ip, e] of ipDaily) {
      if (e.day !== utcDay() && e.reserved === 0) ipDaily.delete(ip);
    }
  }
  if (ipLastAdmitted.size > 5000) {
    for (const [ip, t] of ipLastAdmitted) {
      if (now - t >= WINDOW_MS) ipLastAdmitted.delete(ip);
    }
  }
}
// Per-user free allowance (in-instance). The entry object is captured by
// the reservation so a UTC-midnight rollover mid-generation settles the
// old day's entry, never the new day's.
function userDailyEntry(ip) {
  let e = ipDaily.get(ip);
  if (!e || e.day !== utcDay()) { e = { day: utcDay(), count: 0, reserved: 0 }; ipDaily.set(ip, e); }
  return e;
}
// Seconds until this IP may generate again, or null if not cooling down.
function cooldownRetry(ip, lim) {
  if (!lim.cooldownSeconds) return null;
  const last = ipLastAdmitted.get(ip);
  if (!last) return null;
  const remainMs = last + lim.cooldownSeconds * 1000 - Date.now();
  return remainMs > 0 ? Math.max(1, Math.ceil(remainMs / 1000)) : null;
}
// Returns null if admitted (and records the hit), else retry-after seconds.
function instanceRateCheck(ip, lim) {
  const now = Date.now();
  prune(now);
  const mine = (ipHits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (mine.length >= lim.perIp) return Math.max(1, Math.ceil((mine[0] + WINDOW_MS - now) / 1000));
  if (globalHits.length >= lim.global) return Math.max(1, Math.ceil((globalHits[0] + WINDOW_MS - now) / 1000));
  mine.push(now); ipHits.set(ip, mine);
  globalHits.push(now);
  return null;
}

// ---- Durable shared limiter (pluggable, no new paid service required) -----
// Active only when BOTH env vars exist (Upstash Redis REST, which is also
// what Vercel KV exposes): UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// (aliases KV_REST_API_URL + KV_REST_API_TOKEN accepted). One atomic Lua
// script increments per-IP + global fixed-window counters and rolls back if
// either cap is exceeded. If configured but unreachable, we FAIL CLOSED
// (503, no upstream call) — the operator opted into durable limiting.
// If not configured, the in-instance caps above apply and the shared-limit
// gap is a documented blocker (per-instance state resets/scales out).
function durableConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
  if (!url || !token) return null;
  let u;
  try { u = new URL(url); } catch { return { invalid: true }; }
  if (u.protocol !== "https:") return { invalid: true };
  return { url: url.replace(/\/+$/, ""), token };
}
// Atomic: cooldown + per-IP/global hourly + daily budget + per-user free
// daily allowance in one script, full rollback on any exceed (a rejected
// request burns no counter and sets no cooldown). KEYS: ipHour, globalHour,
// dailyGlobal, userDay, cooldown. ARGV: perIp, global, windowSec,
// dailyBudget, dayTtlSec, freePerIpDay, cooldownSec.
// Returns {code, dailyCount, userDailyCount, cooldownMs}:
//   1 admitted, 0 hourly rate limited, 2 daily budget exhausted,
//   3 cooling down, 4 per-user free allowance exhausted.
const RATE_LUA = [
  "local ud0 = tonumber(redis.call('GET', KEYS[3]) or '0')",
  "if tonumber(ARGV[6]) > 0 then",
  "  local pttl = redis.call('PTTL', KEYS[4])",
  "  if pttl > 0 then return {3, 0, ud0, pttl} end",
  "end",
  "local ip = redis.call('INCR', KEYS[1])",
  "if ip == 1 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end",
  "local gl = redis.call('INCR', KEYS[2])",
  "if gl == 1 then redis.call('EXPIRE', KEYS[2], ARGV[3]) end",
  "local ud = redis.call('INCR', KEYS[3])",
  "if ud == 1 then redis.call('EXPIRE', KEYS[3], ARGV[4]) end",
  "local function rollback()",
  "  redis.call('DECR', KEYS[1]); redis.call('DECR', KEYS[2])",
  "  redis.call('DECR', KEYS[3]) end",
  "if ud > tonumber(ARGV[5]) then rollback(); return {4, 0, ud - 1, 0} end",
  "if ip > tonumber(ARGV[1]) or gl > tonumber(ARGV[2]) then rollback(); return {0, 0, ud - 1, 0} end",
  "if tonumber(ARGV[6]) > 0 then redis.call('SET', KEYS[4], '1', 'PX', tonumber(ARGV[6]) * 1000) end",
  "return {1, 0, ud, 0}",
].join("\n");
// Per-attempt spend reservation (durable): atomically increments the
// daily attempt counter only while under the effective monetary cap.
// KEYS[1]=daily attempts, ARGV[1]=cap, ARGV[2]=ttlSec.
// Returns {1, count} reserved, or {2, count} cap exhausted (no increment).
const RESERVE_LUA = [
  "local cur = tonumber(redis.call('GET', KEYS[1]) or '0')",
  "if cur >= tonumber(ARGV[1]) then return {2, cur} end",
  "local n = redis.call('INCR', KEYS[1])",
  "if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end",
  "return {1, n}",
].join("\n");
// Refund one per-user free try after an upstream failure (success-only
// charging). Guarded so an expired/missing key is never recreated negative.
const REFUND_LUA = [
  "local v = tonumber(redis.call('GET', KEYS[1]) or '0')",
  "if v > 0 then return redis.call('DECR', KEYS[1]) end",
  "return v",
].join("\n");
async function durableRefundUserDay(cfg, userDayKey) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
      body: JSON.stringify(["EVAL", REFUND_LUA, 1, userDayKey]),
      signal: ctrl.signal,
    });
  } catch { console.error("printilo user-day refund failed"); }
  finally { clearTimeout(timer); }
}
// Returns {verdict: "ok"|"limited"|"budget"|"user_daily"|"cooldown"|"error",
//          dailyCount, userDailyCount, retryAfterSec, userDayKey}.
async function durableRateCheck(cfg, ip, lim) {
  const bucket = Math.floor(Date.now() / WINDOW_MS);
  const ipHash = crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32);
  const userDayKey = "printilo:userday:" + ipHash + ":" + utcDay();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
      body: JSON.stringify(["EVAL", RATE_LUA, 4,
        "printilo:ip:" + ipHash + ":" + bucket,
        "printilo:global:" + bucket,
        userDayKey,
        "printilo:cooldown:" + ipHash,
        String(lim.perIp), String(lim.global), String(WINDOW_MS / 1000),
        String(secondsToUtcMidnight() + 3600),
        String(lim.freePerIpDay), String(lim.cooldownSeconds)]),
      signal: ctrl.signal,
    });
    if (!r.ok) return { verdict: "error" };
    const data = await r.json();
    if (!data || data.error) return { verdict: "error" };
    const result = Array.isArray(data.result) ? data.result : [data.result, null];
    const dailyCount = Number.isFinite(result[1]) ? result[1] : null;
    const userDailyCount = Number.isFinite(result[2]) ? result[2] : null;
    const base = { dailyCount, userDailyCount, userDayKey };
    if (result[0] === 1) return { verdict: "ok", ...base };
    if (result[0] === 2) return { verdict: "budget", ...base };
    if (result[0] === 4) return { verdict: "user_daily", ...base };
    if (result[0] === 3) {
      const ms = Number.isFinite(result[3]) ? result[3] : lim.cooldownSeconds * 1000;
      return { verdict: "cooldown", retryAfterSec: Math.max(1, Math.ceil(ms / 1000)), ...base };
    }
    if (result[0] === 0) return { verdict: "limited", ...base };
    return { verdict: "error" };
  } catch { return { verdict: "error" }; } finally { clearTimeout(timer); }
}

// Reserve one upstream attempt against the durable daily counter.
// {verdict:"ok",count} | {verdict:"budget",count} | {verdict:"error"}.
async function durableReserveAttempt(cfg, lim) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
      body: JSON.stringify(["EVAL", RESERVE_LUA, 1,
        "printilo:daily:" + utcDay(),
        String(effectiveAttemptCap(lim)), String(secondsToUtcMidnight() + 3600)]),
      signal: ctrl.signal,
    });
    if (!r.ok) return { verdict: "error" };
    const data = await r.json();
    if (!data || data.error || !Array.isArray(data.result)) return { verdict: "error" };
    if (data.result[0] === 1) return { verdict: "ok", count: data.result[1] };
    if (data.result[0] === 2) return { verdict: "budget", count: data.result[1] };
    return { verdict: "error" };
  } catch { return { verdict: "error" }; } finally { clearTimeout(timer); }
}

function clientIp(req) {
  // Prefer x-real-ip: Vercel sets it to the connecting client. The first
  // x-forwarded-for entry can be client-supplied when proxies append, which
  // would let one client rotate fake IPs past the per-IP cap.
  const real = String(req.headers["x-real-ip"] || "").trim();
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : String(xff || "")).split(",")[0].trim();
  return (real || first || "unknown").slice(0, 64);
}

// Read + parse the JSON body ourselves (bodyParser disabled below).
// Vercel's lazy req.body getter THROWS on malformed JSON, which produced an
// empty-body 400 in production (verified live 2026-12-25); reading the raw
// stream also makes the 8 KB cap real for chunked bodies with no
// Content-Length. Returns {body} or {status, error}. Never throws.
async function readJsonBody(req) {
  let body;
  try { body = req.body; } catch { return { status: 400, error: "Invalid JSON" }; }
  if (body !== undefined && body !== null && typeof body === "object") return { body };
  if (typeof body === "string" && body.length > 0) {
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) return { status: 413, error: "Request too large" };
    try { return { body: JSON.parse(body) }; } catch { return { status: 400, error: "Invalid JSON" }; }
  }
  if (req && typeof req.on === "function") {
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) return { status: 413, error: "Request too large" };
        chunks.push(chunk);
      }
    } catch { return { status: 400, error: "Invalid JSON" }; }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return { status: 400, error: "Invalid request body" };
    try { return { body: JSON.parse(raw) }; } catch { return { status: 400, error: "Invalid JSON" }; }
  }
  return { status: 400, error: "Invalid request body" };
}

function isSafetyBlock(data) {
  if (!data || typeof data !== "object") return false;
  const pf = data.promptFeedback || {};
  if (pf.blockReason) return true;
  const cand = (data.candidates || [])[0] || {};
  const fr = String(cand.finishReason || "");
  return /SAFETY|PROHIBITED|BLOCKLIST|SPII/i.test(fr);
}

async function handler(req, res) {
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  // Method gate first (no upstream, no state touched): GET etc. -> 405.
  if (req.method !== "POST" && req.method !== "OPTIONS") {
    res.setHeader("Allow", "POST, OPTIONS");
    return fail(res, 405, "method_not_allowed", "POST only");
  }

  // Origin gate BEFORE rate-limit state or any upstream call (A10-A12).
  const origin = allowedOrigin(req.headers.origin);
  if (!origin) return fail(res, 403, "origin_not_allowed", "Origin not allowed");
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Printilo-Session");
  res.setHeader("Access-Control-Expose-Headers",
    "Retry-After, X-Printilo-Model, X-Printilo-Free-Limit, X-Printilo-Free-Remaining");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") return res.status(204).end();

  // Session proof (P0-02): after origin, before body/upstream. Optional
  // mode validates a presented token; required mode fails closed.
  const sMode = sessionMode();
  if (sMode === "misconfigured") {
    return fail(res, 503, "session_not_configured", "AI studio is being upgraded — please try again shortly.");
  }
  if (sMode === "required" || sMode === "optional") {
    const token = req.headers["x-printilo-session"];
    if (token !== undefined && !verifySessionToken(String(token), process.env.PRINTILO_SESSION_SECRET)) {
      return fail(res, 401, "session_invalid", "Your session has expired — please refresh the page and try again.");
    }
    if (sMode === "required" && token === undefined) {
      return fail(res, 401, "session_required", "Your session has expired — please refresh the page and try again.");
    }
  }

  // Content-Type + size gates, still before upstream.
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json") {
    return fail(res, 415, "unsupported_media_type", "Content-Type must be application/json");
  }
  const declared = parseInt(req.headers["content-length"] || "", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return fail(res, 413, "payload_too_large", "Request too large");
  }
  const parsed = await readJsonBody(req);
  if (parsed.error) {
    const code = parsed.status === 413 ? "payload_too_large" : "invalid_json";
    return fail(res, parsed.status, code, parsed.error);
  }
  const body = parsed.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(res, 400, "invalid_request", "Invalid request body");
  }
  if (body.prompt !== undefined && typeof body.prompt !== "string") {
    return fail(res, 400, "invalid_request", "Please describe your design first.");
  }
  if (body.style !== undefined && typeof body.style !== "string") {
    return fail(res, 400, "invalid_request", "Invalid style");
  }
  const clean = s => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const prompt = clean(body.prompt || "").slice(0, MAX_PROMPT);
  const style = clean(body.style || "").slice(0, MAX_STYLE);
  if (prompt.length < 4) {
    return fail(res, 400, "invalid_request", "Please describe your design first.");
  }

  // Owner added the Tier 1 billing key as a NEW var "printilonee"
  // (2026-12-25 23:36 UTC) instead of replacing "printilo"; the old
  // printilo key kept 429ing. Prefer printilonee over the stale var.
  const key = process.env.GEMINI_API_KEY || process.env.printilonee || process.env.printilo;
  if (!key) return fail(res, 503, "ai_not_configured", "AI studio is being upgraded — please try again shortly.");

  const lim = limits();
  const ip = clientIp(req);

  // Concurrency guard + in-flight dedupe (same IP re-submitting same design).
  if (inFlight >= lim.concurrency) {
    res.setHeader("Retry-After", "10");
    return fail(res, 429, "concurrency_limited", "The AI studio is busy — please try again in a few seconds.");
  }
  const dedupeKey = crypto.createHash("sha256").update(ip + "|" + prompt + "|" + style).digest("hex");
  if (inFlightKeys.has(dedupeKey)) {
    return fail(res, 409, "duplicate_in_flight", "That design is already being created — please wait for it to finish.");
  }

  // Reserve the concurrency/dedupe slot BEFORE any await, so concurrent
  // requests cannot all slip past the guard while the durable check runs.
  inFlight += 1;
  inFlightKeys.add(dedupeKey);
  // Per-user free-try reservation: set on admission, settled (charged)
  // only when an image is actually returned; released/refunded in the
  // finally below on every failure path, so upstream quota/auth errors
  // never burn a customer's free designs.
  let userReservation = null; // {entry} in-instance | {cfg, userDayKey} durable
  let userDailyUsed = null; // charged count incl. this request, when known
  const freeHeaders = remaining => {
    res.setHeader("X-Printilo-Free-Limit", String(lim.freePerIpDay));
    if (remaining !== null && remaining !== undefined) {
      res.setHeader("X-Printilo-Free-Remaining", String(Math.max(0, remaining)));
    }
  };
  const userDailyFail = () => {
    freeHeaders(0);
    res.setHeader("Retry-After", String(secondsToUtcMidnight()));
    return fail(res, 429, "user_daily_limit",
      "You've used today's " + lim.freePerIpDay + " free AI designs — please come back tomorrow, or upload your own artwork to continue.");
  };
  const cooldownFail = retryAfterSec => {
    res.setHeader("Retry-After", String(retryAfterSec));
    return fail(res, 429, "cooldown",
      "Please wait a few seconds before creating another design.");
  };
  try {
  // Rate limits + daily budget. Durable (shared) when KV configured, else
  // in-instance. PRINTILO_REQUIRE_DURABLE_LIMITER=1 fails closed (503, loud
  // code) when KV is absent — owner flips it after provisioning KV; leaving
  // it off keeps generation alive on instance caps (documented trade-off).
  const durable = durableConfig();
  if (durable && durable.invalid) {
    await alert("durable_limiter_misconfigured");
    return fail(res, 503, "durable_limiter_unavailable", "AI studio is being upgraded — please try again shortly.");
  }
  if (!durable && envFlag("PRINTILO_REQUIRE_DURABLE_LIMITER")) {
    await alert("durable_limiter_required_but_absent");
    return fail(res, 503, "durable_limiter_required", "AI studio is being upgraded — please try again shortly.");
  }
  let dailyCount = null;
  if (durable) {
    const check = await durableRateCheck(durable, ip, lim);
    dailyCount = check.dailyCount;
    userDailyUsed = check.userDailyCount;
    if (check.verdict === "error") { // configured but unreachable: fail closed
      await alert("durable_limiter_unavailable");
      return fail(res, 503, "durable_limiter_unavailable", "AI studio is being upgraded — please try again shortly.");
    }
    if (check.verdict === "cooldown") return cooldownFail(check.retryAfterSec);
    if (check.verdict === "user_daily") return userDailyFail();
    if (check.verdict === "budget") {
      await alert("daily_budget_exhausted", { dailyBudget: lim.dailyBudget });
      res.setHeader("Retry-After", String(secondsToUtcMidnight()));
      return fail(res, 503, "daily_budget_exhausted", "The AI studio has reached today's limit — please try again tomorrow.");
    }
    if (check.verdict === "limited") {
      res.setHeader("Retry-After", "3600");
      return fail(res, 429, "rate_limited", "Too many designs this hour — please try again later.");
    }
    // Admitted durably: the free try is charged in Redis now and refunded
    // by the finally below unless an image is returned.
    userReservation = { cfg: durable, userDayKey: check.userDayKey };
    // Instance caps still apply as a second, local layer.
    const retry = instanceRateCheck(ip, lim);
    if (retry !== null) {
      res.setHeader("Retry-After", String(retry));
      return fail(res, 429, "rate_limited", "Too many designs this hour — please try again later.");
    }
  } else {
    // Per-user restriction first (shortest/most actionable wait wins);
    // peeks only — a rejected request burns no counter and sets no
    // cooldown. Checks and the reservation below are synchronous (no
    // await between), so parallel requests cannot slip past together.
    const cooling = cooldownRetry(ip, lim);
    if (cooling !== null) return cooldownFail(cooling);
    const entry = userDailyEntry(ip);
    if (entry.count + entry.reserved >= lim.freePerIpDay) return userDailyFail();
    if (dailyBudgetPeek(lim)) {
      await alert("daily_budget_exhausted", { dailyBudget: lim.dailyBudget });
      res.setHeader("Retry-After", String(secondsToUtcMidnight()));
      return fail(res, 503, "daily_budget_exhausted", "The AI studio has reached today's limit — please try again tomorrow.");
    }
    const retry = instanceRateCheck(ip, lim);
    if (retry !== null) {
      res.setHeader("Retry-After", String(retry));
      return fail(res, 429, "rate_limited", "Too many designs this hour — please try again later.");
    }
    dailyCount = dailyState.count; // attempts reserved per model below
    entry.reserved += 1;
    ipLastAdmitted.set(ip, Date.now());
    userReservation = { entry };
    userDailyUsed = entry.count + entry.reserved;
  }
  const attemptCap = effectiveAttemptCap(lim);

  const full = "Create print-ready artwork of exactly this: " + prompt +
    ". Follow every detail, colour, count and any exact text in the description precisely — do not add, remove or change anything." +
    (style ? " Art style: " + style + "." : " Clean premium illustration style.") +
    " Single large centred composition filling the frame, bold clean shapes, isolated on a pure solid white background," +
    " die-cut sticker artwork, no watermark, no border, no frame, no extra objects, no extra text beyond what was asked.";

  const deadline = Date.now() + lim.totalTimeoutMs;
  let sawQuota = false;
  let quotaRetryAfter = 600;
  let upstreamAuthError = false;
  let upstreamRejected = false;
    let budgetExhausted = false;
    let limiterError = false;
    for (const model of MODELS.slice(0, lim.maxAttemptsPerRequest)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      // HARD CAP: reserve this attempt's spend BEFORE calling upstream.
      // Budget=1 means exactly one provider attempt, however it fails.
      if (durable) {
        const rsv = await durableReserveAttempt(durable, lim);
        if (rsv.verdict === "error") { limiterError = true; break; }
        if (rsv.verdict === "budget") { budgetExhausted = true; break; }
        dailyCount = rsv.count;
      } else {
        const n = reserveAttemptInstance(lim);
        if (n === null) { budgetExhausted = true; break; }
        dailyCount = n;
      }
      if (dailyCount !== null && attemptCap > 0 && dailyCount >= Math.ceil(attemptCap * 0.8)) {
        await alert("daily_budget_80pct", { dailyCount, dailyBudget: attemptCap });
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(lim.modelTimeoutMs, remaining));
      try {
        const r = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({
              contents: [{ parts: [{ text: full }] }],
              generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1" } },
            }),
            signal: ctrl.signal,
          }
        );
        if (!r.ok) {
          // Status-only log (never prompt/key) so quota vs auth vs model
          // failures are diagnosable from Vercel runtime logs.
          console.error("printilo upstream", model, r.status);
          // No-retry classes (P0-03): 403 auth/config and 400/422
          // request/safety rejection are deterministic — stop immediately.
          // 429 is per-model quota (see MODELS note): record it and try the
          // next model; upstream_quota only if every model is exhausted.
          // 404/5xx and timeout/network also fall through.
          if (r.status === 429) {
            sawQuota = true;
            const ra = parseInt(r.headers && r.headers.get ? r.headers.get("retry-after") : "", 10);
            if (Number.isFinite(ra)) quotaRetryAfter = Math.min(3600, Math.max(60, ra));
            continue;
          }
          if (r.status === 403) { upstreamAuthError = true; break; }
          if (r.status === 400 || r.status === 422) { upstreamRejected = true; break; }
          continue; // 404/5xx: try fallback model
        }
        const data = await r.json().catch(() => null);
        if (isSafetyBlock(data)) {
          // Safety refusal is deterministic for this prompt: never retry.
          return fail(res, 422, "safety_blocked", "That design could not be created — please reword your description and try again.");
        }
        const parts = (((data && data.candidates || [])[0] || {}).content || {}).parts || [];
        const img = parts.find(p => p.inlineData && typeof p.inlineData.data === "string");
        if (!img) continue;
        const mime = String(img.inlineData.mimeType || "image/png").toLowerCase();
        if (!IMAGE_MIMES.has(mime) || img.inlineData.data.length > MAX_IMAGE_B64) continue;
        // Success: settle the free-try reservation (charged). Clearing
        // userReservation stops the finally below refunding it.
        if (userReservation && userReservation.entry) {
          userReservation.entry.reserved -= 1;
          userReservation.entry.count += 1;
        }
        userReservation = null;
        res.setHeader("Content-Type", mime);
        res.setHeader("X-Printilo-Model", model);
        freeHeaders(userDailyUsed === null ? null : lim.freePerIpDay - userDailyUsed);
        return res.status(200).send(Buffer.from(img.inlineData.data, "base64"));
      } catch (e) {
        console.error("printilo upstream error", model, e && e.name);
        // Timeout (AbortError) or network error: fall through to next model
        // while total deadline remains; loop head enforces the deadline.
        continue;
      } finally {
        clearTimeout(timer);
      }
    }
  // Optional Vercel AI Gateway fallback (2026-12-25): only when every
  // Gemini model quota-429s AND owner enables PRINTILO_GATEWAY_FALLBACK=1
  // (new paid provider - never on by default). Auth: AI_GATEWAY_API_KEY or
  // the deployment OIDC token header. Same per-attempt spend reservation.
  if (sawQuota && !budgetExhausted && !limiterError && envFlag("PRINTILO_GATEWAY_FALLBACK")) {
    const gwToken = process.env.AI_GATEWAY_API_KEY || req.headers["x-vercel-oidc-token"] || process.env.VERCEL_OIDC_TOKEN;
    const gwModel = process.env.PRINTILO_GATEWAY_MODEL || "bfl/flux-2-pro";
    if (gwToken && Date.now() < deadline) {
      let reserved = false;
      if (durable) {
        const rsv = await durableReserveAttempt(durable, lim);
        if (rsv.verdict === "ok") { reserved = true; dailyCount = rsv.count; }
        else if (rsv.verdict === "budget") budgetExhausted = true;
        else limiterError = true;
      } else {
        const n = reserveAttemptInstance(lim);
        if (n === null) budgetExhausted = true; else { reserved = true; dailyCount = n; }
      }
      if (reserved) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(1000, deadline - Date.now()));
        try {
          const r = await fetch("https://ai-gateway.vercel.sh/v1/images/generations", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + gwToken },
            body: JSON.stringify({ model: gwModel, prompt: full, n: 1, response_format: "b64_json" }),
            signal: ctrl.signal,
          });
          if (r.ok) {
            const data = await r.json().catch(() => null);
            const b64 = data && data.data && data.data[0] && data.data[0].b64_json;
            if (typeof b64 === "string" && b64.length <= MAX_IMAGE_B64) {
              if (userReservation && userReservation.entry) {
                userReservation.entry.reserved -= 1;
                userReservation.entry.count += 1;
              }
              userReservation = null;
              res.setHeader("Content-Type", "image/png");
              res.setHeader("X-Printilo-Model", "gateway:" + gwModel);
              freeHeaders(userDailyUsed === null ? null : lim.freePerIpDay - userDailyUsed);
              return res.status(200).send(Buffer.from(b64, "base64"));
            }
          } else {
            console.error("printilo gateway upstream", gwModel, r.status);
          }
        } catch (e) {
          console.error("printilo gateway error", gwModel, e && e.name);
        } finally { clearTimeout(timer); }
      }
    }
  }
  if (limiterError) {
    await alert("durable_limiter_unavailable");
    return fail(res, 503, "durable_limiter_unavailable", "AI studio is being upgraded — please try again shortly.");
  }
  if (budgetExhausted) {
    await alert("daily_budget_exhausted", { dailyBudget: attemptCap });
    res.setHeader("Retry-After", String(secondsToUtcMidnight()));
    return fail(res, 503, "daily_budget_exhausted", "The AI studio has reached today's limit — please try again tomorrow.");
  }
  if (sawQuota) {
    await alert("upstream_quota_exhausted");
    res.setHeader("Retry-After", String(quotaRetryAfter));
    return fail(res, 503, "upstream_quota", "The AI studio is at capacity right now — please try again shortly.");
  }
  if (upstreamAuthError) {
    await alert("upstream_auth_error");
    return fail(res, 503, "upstream_auth_error", "AI studio is being upgraded — please try again shortly.");
  }
  if (upstreamRejected) {
    return fail(res, 422, "upstream_rejected", "That design could not be created — please reword your description and try again.");
  }
  return fail(res, 502, "upstream_error", "The AI studio could not create that design — please try again.");
  } finally {
    // Unsettled reservation = no image returned: release/refund the free
    // try (best-effort for Redis; never masks the original response).
    if (userReservation) {
      if (userReservation.entry) userReservation.entry.reserved -= 1;
      else if (userReservation.cfg) {
        await durableRefundUserDay(userReservation.cfg, userReservation.userDayKey);
      }
      userReservation = null;
    }
    inFlight -= 1;
    inFlightKeys.delete(dedupeKey);
  }
}

module.exports = handler;
// Shared by the webhook endpoints so a failed paid-order automation alerts
// instead of failing silently (no-op until PRINTILO_ALERT_WEBHOOK_URL set).
module.exports.alert = alert;
// bodyParser off: handler reads the raw stream itself (see readJsonBody).
module.exports.config = { maxDuration: 60, api: { bodyParser: false } };
// Test-only hooks (no behaviour change in production).
// Non-secret configuration status for /api/health. Modes + public limit
// tunables only — never secret values, usage counts, or key material.
function configStatus() {
  const durable = durableConfig();
  return {
    ok: true,
    service: "printilo-ai",
    durableLimiter: durable ? (durable.invalid ? "misconfigured" : "configured") : "not_configured",
    requireDurableLimiter: envFlag("PRINTILO_REQUIRE_DURABLE_LIMITER"),
    dailyBudget: limits().dailyBudget,
    dailySpendCapPence: limits().dailySpendCapPence,
    costPerAttemptPence: limits().costPerAttemptPence,
    effectiveDailyAttemptCap: effectiveAttemptCap(limits()),
    maxAttemptsPerRequest: limits().maxAttemptsPerRequest,
    spendReservation: "per_attempt_hard_cap",
    // Per-user restriction tunables (not secrets): lets the owner verify
    // the live restriction from /api/health without a generation.
    freePerIpDay: limits().freePerIpDay,
    cooldownSeconds: limits().cooldownSeconds,
    perIpHour: limits().perIp,
    alertWebhook: Boolean(process.env.PRINTILO_ALERT_WEBHOOK_URL),
    sessionProof: sessionMode(),
    // Webhook automation wiring (booleans only, never values): lets the
    // owner verify each secure-entry step landed, from /api/health alone.
    automation: {
      shopifyWebhookSecret: Boolean(process.env.SHOPIFY_WEBHOOK_SECRET),
      shopifyAdminToken: Boolean(process.env.SHOPIFY_ADMIN_TOKEN),
      printifyToken: Boolean(process.env.PRINTIFY_API_TOKEN),
      resendKey: Boolean(process.env.RESEND_API_KEY),
      proofSecret: Boolean(process.env.PRINTILO_PROOF_SECRET),
      internalSecret: Boolean(process.env.PRINTILO_INTERNAL_SECRET),
      idempotency: "order-tag+kv-claim+deterministic-draft+resend-key",
    },
    aiConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.printilonee || process.env.printilo),
    gatewayFallback: envFlag("PRINTILO_GATEWAY_FALLBACK"),
  };
}
module.exports._test = {
  allowedOrigin,
  mintSessionToken,
  verifySessionToken,
  configStatus,
  reset() {
    ipHits.clear(); globalHits = []; inFlight = 0; inFlightKeys.clear();
    dailyState = { day: "", count: 0 }; alertsSent.clear();
    ipDaily.clear(); ipLastAdmitted.clear();
  },
  state() { return { inFlight, dedupe: inFlightKeys.size, globalHits: globalHits.length, dailyCount: dailyState.count }; },
};
