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
// Origin + rate caps + global budget is the practical control here; true
// per-customer auth requires a Shopify app proxy / customer-account session.
// Origin headers can be spoofed by non-browser clients — the caps below bound
// the blast radius; they do not make this endpoint authenticated.
"use strict";
const crypto = require("crypto");

const MODELS = ["gemini-nano-banana-2.1", "gemini-3.1-flash-image"];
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
    concurrency: envInt("PRINTILO_MAX_CONCURRENCY", 4, 1, 32),
    modelTimeoutMs: envInt("PRINTILO_MODEL_TIMEOUT_MS", 25000, 50, 55000),
    totalTimeoutMs: envInt("PRINTILO_TOTAL_TIMEOUT_MS", 50000, 50, 58000),
  };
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

function prune(now) {
  globalHits = globalHits.filter(t => now - t < WINDOW_MS);
  if (ipHits.size > 5000) { // bound memory under IP churn
    for (const [ip, ts] of ipHits) {
      const kept = ts.filter(t => now - t < WINDOW_MS);
      if (kept.length) ipHits.set(ip, kept); else ipHits.delete(ip);
    }
  }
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
const RATE_LUA = [
  "local ip = redis.call('INCR', KEYS[1])",
  "if ip == 1 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end",
  "local gl = redis.call('INCR', KEYS[2])",
  "if gl == 1 then redis.call('EXPIRE', KEYS[2], ARGV[3]) end",
  "if ip > tonumber(ARGV[1]) or gl > tonumber(ARGV[2]) then",
  "  redis.call('DECR', KEYS[1]); redis.call('DECR', KEYS[2]); return 0 end",
  "return 1",
].join("\n");
// Returns "ok" | "limited" | "error".
async function durableRateCheck(cfg, ip, lim) {
  const bucket = Math.floor(Date.now() / WINDOW_MS);
  const ipHash = crypto.createHash("sha256").update(ip).digest("hex").slice(0, 32);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
      body: JSON.stringify(["EVAL", RATE_LUA, 2,
        "printilo:ip:" + ipHash + ":" + bucket,
        "printilo:global:" + bucket,
        String(lim.perIp), String(lim.global), String(WINDOW_MS / 1000)]),
      signal: ctrl.signal,
    });
    if (!r.ok) return "error";
    const data = await r.json();
    if (data && data.error) return "error";
    return data && data.result === 1 ? "ok" : "limited";
  } catch { return "error"; } finally { clearTimeout(timer); }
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
    return res.status(405).json({ error: "POST only" });
  }

  // Origin gate BEFORE rate-limit state or any upstream call (A10-A12).
  const origin = allowedOrigin(req.headers.origin);
  if (!origin) return res.status(403).json({ error: "Origin not allowed" });
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") return res.status(204).end();

  // Content-Type + size gates, still before upstream.
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json") {
    return res.status(415).json({ error: "Content-Type must be application/json" });
  }
  const declared = parseInt(req.headers["content-length"] || "", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return res.status(413).json({ error: "Request too large" });
  }
  const parsed = await readJsonBody(req);
  if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
  const body = parsed.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ error: "Invalid request body" });
  }
  if (body.prompt !== undefined && typeof body.prompt !== "string") {
    return res.status(400).json({ error: "Please describe your design first." });
  }
  if (body.style !== undefined && typeof body.style !== "string") {
    return res.status(400).json({ error: "Invalid style" });
  }
  const clean = s => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const prompt = clean(body.prompt || "").slice(0, MAX_PROMPT);
  const style = clean(body.style || "").slice(0, MAX_STYLE);
  if (prompt.length < 4) {
    return res.status(400).json({ error: "Please describe your design first." });
  }

  const key = process.env.GEMINI_API_KEY || process.env.printilo;
  if (!key) return res.status(503).json({ error: "AI studio is being upgraded — please try again shortly." });

  const lim = limits();
  const ip = clientIp(req);

  // Concurrency guard + in-flight dedupe (same IP re-submitting same design).
  if (inFlight >= lim.concurrency) {
    res.setHeader("Retry-After", "10");
    return res.status(429).json({ error: "The AI studio is busy — please try again in a few seconds." });
  }
  const dedupeKey = crypto.createHash("sha256").update(ip + "|" + prompt + "|" + style).digest("hex");
  if (inFlightKeys.has(dedupeKey)) {
    return res.status(409).json({ error: "That design is already being created — please wait for it to finish." });
  }

  // Reserve the concurrency/dedupe slot BEFORE any await, so concurrent
  // requests cannot all slip past the guard while the durable check runs.
  inFlight += 1;
  inFlightKeys.add(dedupeKey);
  try {
  // Rate limits: durable shared limiter if configured, else in-instance caps.
  const durable = durableConfig();
  if (durable && durable.invalid) {
    return res.status(503).json({ error: "AI studio is being upgraded — please try again shortly." });
  }
  if (durable) {
    const verdict = await durableRateCheck(durable, ip, lim);
    if (verdict === "error") { // configured but unreachable: fail closed
      return res.status(503).json({ error: "AI studio is being upgraded — please try again shortly." });
    }
    if (verdict === "limited") {
      res.setHeader("Retry-After", "3600");
      return res.status(429).json({ error: "Too many designs this hour — please try again later." });
    }
    // Instance caps still apply as a second, local layer.
    const retry = instanceRateCheck(ip, lim);
    if (retry !== null) {
      res.setHeader("Retry-After", String(retry));
      return res.status(429).json({ error: "Too many designs this hour — please try again later." });
    }
  } else {
    const retry = instanceRateCheck(ip, lim);
    if (retry !== null) {
      res.setHeader("Retry-After", String(retry));
      return res.status(429).json({ error: "Too many designs this hour — please try again later." });
    }
  }

  const full = "Create print-ready artwork of exactly this: " + prompt +
    ". Follow every detail, colour, count and any exact text in the description precisely — do not add, remove or change anything." +
    (style ? " Art style: " + style + "." : " Clean premium illustration style.") +
    " Single large centred composition filling the frame, bold clean shapes, isolated on a pure solid white background," +
    " die-cut sticker artwork, no watermark, no border, no frame, no extra objects, no extra text beyond what was asked.";

  const deadline = Date.now() + lim.totalTimeoutMs;
  let sawQuota = false;
    for (const model of MODELS) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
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
          if (r.status === 429) { sawQuota = true; continue; } // other model may have quota
          if (r.status === 400 || r.status === 403) break; // request/safety class: no retry
          continue; // 404/5xx: try fallback model
        }
        const data = await r.json().catch(() => null);
        if (isSafetyBlock(data)) {
          // Safety refusal is deterministic for this prompt: never retry.
          return res.status(422).json({ error: "That design could not be created — please reword your description and try again." });
        }
        const parts = (((data && data.candidates || [])[0] || {}).content || {}).parts || [];
        const img = parts.find(p => p.inlineData && typeof p.inlineData.data === "string");
        if (!img) continue;
        const mime = String(img.inlineData.mimeType || "image/png").toLowerCase();
        if (!IMAGE_MIMES.has(mime) || img.inlineData.data.length > MAX_IMAGE_B64) continue;
        res.setHeader("Content-Type", mime);
        res.setHeader("X-Printilo-Model", model);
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
  if (sawQuota) {
    res.setHeader("Retry-After", "600");
    return res.status(503).json({ error: "The AI studio is at capacity right now — please try again shortly." });
  }
  return res.status(502).json({ error: "The AI studio could not create that design — please try again." });
  } finally {
    inFlight -= 1;
    inFlightKeys.delete(dedupeKey);
  }
}

module.exports = handler;
// bodyParser off: handler reads the raw stream itself (see readJsonBody).
module.exports.config = { maxDuration: 60, api: { bodyParser: false } };
// Test-only hooks (no behaviour change in production).
module.exports._test = {
  allowedOrigin,
  reset() { ipHits.clear(); globalHits = []; inFlight = 0; inFlightKeys.clear(); },
  state() { return { inFlight, dedupe: inFlightKeys.size, globalHits: globalHits.length }; },
};
