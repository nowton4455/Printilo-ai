# Printilo AI

Secure server-side proxy for Printilo's AI design generator (shopprintilo.com).
The storefront calls `POST /api/generate` with `{prompt, style}`; the proxy
builds an exact-detail prompt and generates with Gemini image models
(Nano Banana 2.1 first, 3.1 Flash Image fallback), origin-locked to
shopprintilo.com with a per-IP rate limit.

## Setup (Vercel)

1. Import this repo into Vercel as project `printilo-ai`.
2. Settings → Environment Variables → add `GEMINI_API_KEY` (the owner's existing sensitive
   `printilo` production variable is also accepted)
   (key from https://aistudio.google.com/apikey) for Production.
3. Redeploy.

Never commit the key. It lives only in Vercel environment variables.

## Hardening (2026-12-24, QA A10-A14)

- Strict origin allowlist enforced BEFORE rate-limit/upstream:
  `https://shopprintilo.com`, `https://www.shopprintilo.com`,
  `https://si01hj-0k.myshopify.com` (Printilo's own store only — any other
  `*.myshopify.com` store is rejected; wildcard removed 2026-12-25). Missing/malformed/lookalike origins and
  non-allowed `OPTIONS` get `403` with zero upstream calls.
- `application/json` only (415), 8 KB body cap (413), prompt ≤500 / style ≤80.
- Per-model 25 s `AbortController` timeout + 50 s total deadline
  (`maxDuration` 60 in `vercel.json`); no retry on safety blocks (422) or
  upstream 400/403; fallback model on 404/429/5xx/timeout.
- Rate limits: 20/IP/hour + 120/hour global per instance, max 4 concurrent,
  in-flight duplicate (same IP+prompt+style) → 409.
- Durable shared limit (optional, pluggable): set
  `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (or Vercel KV's
  `KV_REST_API_URL` + `KV_REST_API_TOKEN`) and an atomic Lua fixed-window
  limiter applies across instances, failing closed (503) if unreachable.
  Without those vars only the per-instance caps apply — shared limiting is
  NOT active until a Redis/KV store is provisioned.
- A Shopify theme cannot hold a secret, so there is no client token; origin
  + caps bound abuse. True per-customer auth needs a Shopify app proxy.
- Tests: `npm test` (mocked fetch, no real generation).
- 2026-12-25 live-test fixes: raw-stream body reading (`bodyParser: false`)
  so malformed JSON returns a JSON `400` (Vercel's lazy parser returned an
  empty body) and the 8 KB cap covers chunked bodies; `x-real-ip` preferred
  over spoofable `x-forwarded-for` for rate-limit keying; upstream failures
  logged status-only (model + HTTP status, never prompt/key).

## P0 hardening (2026-12-25, A-Z Final QA P0-01/02/03 backend)

- **Daily budget:** `PRINTILO_DAILY_BUDGET` (default 1000/day UTC). Shared
  atomic counter in Redis when KV is configured (same Lua script as the
  hourly limiter, full rollback on exceed); in-instance counter otherwise.
  Exhausted → `503 daily_budget_exhausted` + `Retry-After` to UTC midnight.
- **Durable limiter fail-closed:** configured-but-unreachable/misconfigured
  KV → `503`, zero upstream. `PRINTILO_REQUIRE_DURABLE_LIMITER=1` also fails
  closed (`503 durable_limiter_required`) when KV is absent. **Trade-off:**
  that flag is OFF by default because no KV store is provisioned yet —
  turning it on today would break AI generation entirely. Provision KV,
  verify `/api/health` shows `durableLimiter:"configured"`, then flip it.
  Until then per-instance caps + daily budget apply and health reports
  `not_configured` loudly rather than pretending shared limiting is active.
- **Alerts:** `PRINTILO_ALERT_WEBHOOK_URL` (https) receives deduped JSON
  events (`daily_budget_80pct`, `daily_budget_exhausted`,
  `durable_limiter_unavailable`, `upstream_quota_exhausted`,
  `upstream_auth_error`) — no prompt/IP/key. Fire-and-forget, 2 s timeout.
- **Session proof (P0-02):** optional HMAC token `X-Printilo-Session`
  (`v1.<exp>.<nonce>.<sig>`, ≤1 h life) verified against
  `PRINTILO_SESSION_SECRET`. Secret set → presented tokens validated,
  absent still allowed (migration). `PRINTILO_REQUIRE_SESSION_TOKEN=1` →
  missing/invalid `401`, and require-without-secret fails closed `503`.
  Tokens must be minted server-side (Shopify app proxy); **the secret must
  never ship in the theme**. Origin allowlist is retained and checked first.
- **Health:** `GET /api/health` → modes/booleans only, no secrets/counts.
- **Error semantics (P0-03):** every error JSON is `{error, code}` (additive).
  Upstream no-retry classes stop after exactly one call: safety `422
  safety_blocked`, upstream 400/422 `422 upstream_rejected`, 403 `503
  upstream_auth_error`. Gemini quota is per model, so upstream 429 falls
  through the bounded model list (nano-banana-2.1 → 3.1-flash-image →
  3.1-flash-lite-image → 2.5-flash-image, max 4 calls); `503
  upstream_quota` + `Retry-After` only if every model is exhausted
  (2026-12-25: production key 429'd instantly on model 1, fallback was
  never tried under the old no-retry rule). 404/5xx/timeout/network also
  fall through. Frontend must
  never auto-retry 401/403/409/413/415/422/429; 503 only after `Retry-After`.
- Tests: 35 mocked (`npm test`), incl. shared-counter-across-instances,
  fail-closed, budget, alerts, session modes, no-retry, health.
