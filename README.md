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
