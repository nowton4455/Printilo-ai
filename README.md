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

## Per-user restriction (2026-12-25, owner order)

- **Free allowance:** `PRINTILO_FREE_PER_IP_DAY` (default **5**) successful
  generations per IP per UTC day. Exhausted → `429 user_daily_limit`,
  `Retry-After` to UTC midnight, message tells the customer to come back
  tomorrow or upload their own artwork. IP is the only user identity a
  public Shopify theme can present (see auth note above): shared NAT
  shares the allowance; IP rotation stays bounded by the 20/IP/hour,
  120/hour global and 1000/day budget caps.
- **Cooldown:** `PRINTILO_COOLDOWN_SECONDS` (default **20**) between
  admitted generations for the same IP → `429 cooldown` + `Retry-After`.
  A real generation normally takes longer than the cooldown, so
  legitimate users rarely see it; scripted hammering does.
- **Success-only charging:** admission reserves a free try (parallel
  requests cannot overshoot the cap); only a returned image charges it.
  Upstream quota/auth/safety failures release (in-instance) or refund
  (Redis `DECR`, guarded) the try — a broken upstream never eats a
  customer's free designs. Cooldown/hourly/global counters still count
  admitted attempts, as before.
- **Headers:** success and `user_daily_limit` responses carry
  `X-Printilo-Free-Limit` / `X-Printilo-Free-Remaining` (CORS-exposed)
  so the theme can show "x free designs left today" without guessing.
- **Enforcement scope:** shared across instances only when the durable
  KV limiter is configured (same Lua script, now 5 keys: ip-hour,
  global-hour, daily budget, user-day, cooldown). Without KV it is
  per-instance, like the hourly caps — provision KV for a hard cap.
  `/api/health` reports `freePerIpDay` / `cooldownSeconds` / `perIpHour`
  so the live restriction is verifiable without spending a generation.
- Frontend rule addition: never auto-retry `429 user_daily_limit` /
  `429 cooldown` before `Retry-After`; show the `error` message as-is.
- Tests: 41 mocked (`npm test`), incl. defaults, cap, cooldown,
  failure-refund, parallel-reservation and durable verdicts (A36-A41).

## Monetary hard cap (2026-12-25 audit blocker, v1.5.0)

- `PRINTILO_DAILY_BUDGET` now counts upstream **attempts**, not requests.
  Every model try reserves spend **before** the Gemini call (atomic Redis
  `RESERVE_LUA` when KV configured; synchronous in-instance counter
  otherwise) and reservations are **never refunded** — a failed/429 attempt
  may still be billed, so protection assumes the worst.
- `PRINTILO_DAILY_SPEND_CAP_PENCE` (default 2000 = GBP 20/day) +
  `PRINTILO_COST_PER_ATTEMPT_PENCE` (default 10p conservative reservation,
  not a quoted Gemini price) -> effective cap 200 attempts/day.
  Budget=1 now means exactly **one** provider attempt (test A42; previously
  one request fanned out to 4 models).
- `PRINTILO_MAX_ATTEMPTS_PER_REQUEST` (default 4, clamp 1-4).
- Exhausted -> `503 daily_budget_exhausted`; durable reserve unreachable ->
  fail-closed `503 durable_limiter_unavailable`, zero upstream for that try.
- `/api/health` exposes `dailySpendCapPence`, `costPerAttemptPence`,
  `effectiveDailyAttemptCap`, `maxAttemptsPerRequest`,
  `spendReservation:"per_attempt_hard_cap"`.
- **Still required for a cross-instance hard cap:** provision Upstash/Vercel
  KV, set the REST env pair, verify health `durableLimiter:"configured"`,
  then `PRINTILO_REQUIRE_DURABLE_LIMITER=1`. Without KV the cap is
  per-instance (health says `not_configured` — do not claim otherwise).
  Session proof likewise stays off until an app-proxy mints tokens and
  `PRINTILO_REQUIRE_SESSION_TOKEN=1` is flipped.
- Tests: 45 mocked (`npm test`), A42-A45 cover the hard cap.

## Webhook automation + idempotency (2026-12-26)

`api/shopify-order.js` (orders/paid, raw-body HMAC) -> Printify proof draft
-> Resend proof mail (Printify mockup, Yes/No). Sender: Resend,
`Printilo <proofs@shopprintilo.com>`. Fail-closed: missing
SHOPIFY_WEBHOOK_SECRET / PRINTIFY_API_TOKEN / RESEND_API_KEY /
PRINTILO_PROOF_SECRET = 503, manual flow runs. `/api/health` reports each
wiring boolean under `automation` (never values).

Retry idempotency, four layers (lib/automation.js): (1) order tag
`printilo-proof-sent` checked in the webhook payload and, when
SHOPIFY_ADMIN_TOKEN exists, via GraphQL; tagsAdd after a successful mail.
Yes/No actions likewise tag-guarded (`printilo-in-production` /
`printilo-cancelled`). (2) Atomic KV claim (same Upstash/Vercel-KV env pair
as the limiter) before any side effect, released on failure. (3)
Deterministic Printify draft title/file_name carrying the dedupe key;
existing draft reused. (4) Resend `Idempotency-Key` (24h) with a
deterministic token expiry so retries send a byte-identical payload;
Resend 409 counts as already-sent.

Session minting: `api/session.js` + `lib/session.js` are code-ready but
unwired — mints X-Printilo-Session tokens only for Shopify app-proxy
requests with a valid signature (SHOPIFY_APP_PROXY_SECRET +
PRINTILO_SESSION_SECRET; otherwise 503). Flip
PRINTILO_REQUIRE_SESSION_TOKEN=1 only after the proxy route + theme fetch
are live and verified; same order for PRINTILO_REQUIRE_DURABLE_LIMITER=1
(provision KV pair first, verify `durableLimiter:"configured"` on
/api/health, then flip, then re-probe).
