// Mocked regression tests for api/generate.js — NO real upstream calls.
// global.fetch is stubbed in every test; "upstream" = generativelanguage calls.
"use strict";
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const handler = require("../api/generate.js");

const IMG_B64 = Buffer.from("fakepngbytes").toString("base64");
let calls; // every fetch call {url, opts}
let fetchImpl;

function imageResponse(model) {
  return {
    ok: true, status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: IMG_B64 } }] } }] }),
  };
}
function statusResponse(status) {
  return { ok: false, status, json: async () => ({ error: { status } }) };
}

beforeEach(() => {
  handler._test.reset();
  calls = [];
  fetchImpl = async () => imageResponse();
  global.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return fetchImpl(url, opts); };
  process.env.GEMINI_API_KEY = "test-key-not-real";
  delete process.env.printilo;
  delete process.env.printilonee;
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
  delete process.env.PRINTILO_MODEL_TIMEOUT_MS; delete process.env.PRINTILO_TOTAL_TIMEOUT_MS;
  delete process.env.PRINTILO_RATE_PER_IP_HOUR; delete process.env.PRINTILO_RATE_GLOBAL_HOUR;
  delete process.env.PRINTILO_MAX_CONCURRENCY;
  delete process.env.PRINTILO_REQUIRE_DURABLE_LIMITER;
  delete process.env.PRINTILO_DAILY_BUDGET;
  delete process.env.PRINTILO_DAILY_SPEND_CAP_PENCE;
  delete process.env.PRINTILO_COST_PER_ATTEMPT_PENCE;
  delete process.env.PRINTILO_MAX_ATTEMPTS_PER_REQUEST;
  delete process.env.PRINTILO_ALERT_WEBHOOK_URL;
  delete process.env.PRINTILO_SESSION_SECRET;
  delete process.env.PRINTILO_REQUIRE_SESSION_TOKEN;
  // Legacy tests exercise hourly/budget/concurrency caps with many rapid
  // same-IP requests, so the per-user restriction (default 5/day + 20 s
  // cooldown, tested explicitly in A36-A41) is opened up here.
  process.env.PRINTILO_FREE_PER_IP_DAY = "100";
  process.env.PRINTILO_COOLDOWN_SECONDS = "0";
});
afterEach(() => { delete global.fetch; });

function mockRes() {
  return {
    statusCode: null, headers: {}, body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
  };
}
function req(over = {}) {
  return {
    method: "POST",
    headers: { origin: "https://shopprintilo.com", "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    body: { prompt: "a red fox wearing sunglasses", style: "sticker" },
    ...over,
    headers: { origin: "https://shopprintilo.com", "content-type": "application/json", "x-forwarded-for": "203.0.113.7", ...(over.headers || {}) },
  };
}
const upstream = () => calls.filter(c => c.url.includes("generativelanguage.googleapis.com"));
async function run(r) { const res = mockRes(); await handler(r, res); return res; }

test("A01 allowed origin shopprintilo.com -> 200 image, 1 upstream, abort signal present", async () => {
  const res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["access-control-allow-origin"], "https://shopprintilo.com");
  assert.equal(res.headers["content-type"], "image/png");
  assert.equal(upstream().length, 1);
  assert.ok(upstream()[0].opts.signal instanceof AbortSignal, "timeout signal must be passed");
  assert.equal(upstream()[0].opts.headers["x-goog-api-key"], "test-key-not-real");
});

test("A02 www.shopprintilo.com allowed", async () => {
  const res = await run(req({ headers: { origin: "https://www.shopprintilo.com" } }));
  assert.equal(res.statusCode, 200); assert.equal(upstream().length, 1);
});

test("A03 own myshopify store allowed; any other myshopify store -> 403", async () => {
  const res = await run(req({ headers: { origin: "https://si01hj-0k.myshopify.com" } }));
  assert.equal(res.statusCode, 200); assert.equal(upstream().length, 1);
  assert.equal(res.headers["access-control-allow-origin"], "https://si01hj-0k.myshopify.com");
  for (const origin of ["https://printilo.myshopify.com", "https://other-store.myshopify.com", "https://a.b.myshopify.com"]) {
    const r2 = await run(req({ headers: { origin } }));
    assert.equal(r2.statusCode, 403, origin);
  }
  assert.equal(upstream().length, 1, "foreign stores must not reach upstream");
});

test("A04 evil origin -> 403, ZERO upstream, no ACAO", async () => {
  const res = await run(req({ headers: { origin: "https://evil.example.com" } }));
  assert.equal(res.statusCode, 403); assert.equal(upstream().length, 0);
  assert.equal(res.headers["access-control-allow-origin"], undefined);
});

test("A05 missing origin -> 403, ZERO upstream", async () => {
  const r = req(); delete r.headers.origin;
  const res = await run(r);
  assert.equal(res.statusCode, 403); assert.equal(upstream().length, 0);
});

test("A06 malformed origin -> 403, no throw, ZERO upstream", async () => {
  for (const bad of ["::::", "not a url", "https://", "://shopprintilo.com", "null", ""]) {
    const res = await run(req({ headers: { origin: bad } }));
    assert.equal(res.statusCode, 403, JSON.stringify(bad));
  }
  assert.equal(upstream().length, 0);
});

test("A07 lookalike / downgrade origins -> 403, ZERO upstream", async () => {
  const bad = [
    "https://evilshopprintilo.com",
    "https://shopprintilo.com.evil.com",
    "https://x.myshopify.com.evil.com",
    "https://myshopify.com",               // bare, no subdomain label
    "https://.myshopify.com",
    "http://shopprintilo.com",             // not https
    "https://shopprintilo.com:8443",       // non-default port
    "https://shopprintilo.com/path",       // origin with path
    "https://user@shopprintilo.com",       // credentials
    "https://sub.shopprintilo.com",        // unlisted subdomain
  ];
  for (const origin of bad) {
    const res = await run(req({ headers: { origin } }));
    assert.equal(res.statusCode, 403, origin);
  }
  assert.equal(upstream().length, 0);
});

test("A08 OPTIONS: allowed 204 + ACAO; evil/missing 403; zero upstream", async () => {
  let res = await run(req({ method: "OPTIONS" }));
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["access-control-allow-origin"], "https://shopprintilo.com");
  res = await run(req({ method: "OPTIONS", headers: { origin: "https://evil.example.com" } }));
  assert.equal(res.statusCode, 403);
  const r = req({ method: "OPTIONS" }); delete r.headers.origin;
  res = await run(r);
  assert.equal(res.statusCode, 403);
  assert.equal(upstream().length, 0);
});

test("A09 GET/PUT/DELETE -> 405, zero upstream", async () => {
  for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
    const res = await run(req({ method }));
    assert.equal(res.statusCode, 405, method);
  }
  assert.equal(upstream().length, 0);
});

test("A10 wrong/missing content-type -> 415, zero upstream", async () => {
  let res = await run(req({ headers: { "content-type": "text/plain" } }));
  assert.equal(res.statusCode, 415);
  const r = req(); delete r.headers["content-type"];
  res = await run(r);
  assert.equal(res.statusCode, 415);
  res = await run(req({ headers: { "content-type": "application/json; charset=utf-8" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(upstream().length, 1);
});

test("A11 oversize body -> 413, zero upstream (declared + actual)", async () => {
  let res = await run(req({ headers: { "content-length": "99999" } }));
  assert.equal(res.statusCode, 413);
  res = await run(req({ body: JSON.stringify({ prompt: "x".repeat(9000) }) }));
  assert.equal(res.statusCode, 413);
  assert.equal(upstream().length, 0);
});

test("A12 prompt bounds: too short/non-string/invalid JSON -> 400 zero upstream; >500 truncated", async () => {
  for (const body of [{ prompt: "ab" }, { prompt: 42 }, { prompt: { x: 1 } }, {}, [], "not json{"]) {
    const res = await run(req({ body }));
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(upstream().length, 0);
  const res = await run(req({ body: { prompt: "fox " + "y".repeat(2000), style: "z".repeat(500) } }));
  assert.equal(res.statusCode, 200);
  const sent = JSON.parse(upstream()[0].opts.body).contents[0].parts[0].text;
  assert.ok(!sent.includes("y".repeat(600)), "prompt must be truncated to bound");
  assert.ok(!sent.includes("z".repeat(100)), "style must be truncated to bound");
});

test("A13 per-model timeout aborts via AbortController; total deadline bounds all models", async () => {
  process.env.PRINTILO_MODEL_TIMEOUT_MS = "70";
  process.env.PRINTILO_TOTAL_TIMEOUT_MS = "600";
  let aborts = 0;
  fetchImpl = (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener("abort", () => { aborts++; const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  const t0 = Date.now();
  const res = await run(req());
  const elapsed = Date.now() - t0;
  assert.equal(res.statusCode, 502);
  assert.equal(upstream().length, 4, "all models attempted within deadline");
  assert.ok(upstream().every(c => c.opts.signal instanceof AbortSignal));
  assert.equal(aborts, 4);
  assert.ok(elapsed < 3000, "timeouts must bound total time, took " + elapsed + "ms");
});

test("A14 safety block -> 422, NO retry on fallback model", async () => {
  fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ promptFeedback: { blockReason: "SAFETY" }, candidates: [] }),
  });
  const res = await run(req());
  assert.equal(res.statusCode, 422);
  assert.equal(upstream().length, 1);
  // finishReason variant
  handler._test.reset(); calls = [];
  fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] }),
  });
  const res2 = await run(req());
  assert.equal(res2.statusCode, 422);
  assert.equal(upstream().length, 1);
});

test("A15 fallback: 500 on model 1 -> success on model 2; 400 -> 422 no retry", async () => {
  let n = 0;
  fetchImpl = async () => (++n === 1 ? statusResponse(500) : imageResponse());
  let res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(upstream().length, 2);
  assert.match(res.headers["x-printilo-model"], /flash-image/);
  handler._test.reset(); calls = [];
  fetchImpl = async () => statusResponse(400);
  res = await run(req());
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, "upstream_rejected");
  assert.equal(upstream().length, 1, "400 must not retry");
});

test("A16 per-IP rate limit: 20/hr admitted, 21st -> 429 zero extra upstream", async () => {
  for (let i = 0; i < 20; i++) {
    const res = await run(req({ body: { prompt: "design number " + i } }));
    assert.equal(res.statusCode, 200, "req " + i);
  }
  const res = await run(req({ body: { prompt: "one too many" } }));
  assert.equal(res.statusCode, 429);
  assert.ok(res.headers["retry-after"]);
  assert.equal(upstream().length, 20);
  // different IP still admitted (global cap not hit)
  const res2 = await run(req({ headers: { "x-forwarded-for": "198.51.100.9" }, body: { prompt: "other ip design" } }));
  assert.equal(res2.statusCode, 200);
});

test("A17 global instance cap -> 429 even across IPs", async () => {
  process.env.PRINTILO_RATE_GLOBAL_HOUR = "3";
  for (let i = 0; i < 3; i++) {
    const res = await run(req({ headers: { "x-forwarded-for": "10.0.0." + i }, body: { prompt: "global " + i } }));
    assert.equal(res.statusCode, 200);
  }
  const res = await run(req({ headers: { "x-forwarded-for": "10.0.0.99" }, body: { prompt: "over global" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(upstream().length, 3);
});

test("A18 concurrency guard + in-flight dedupe", async () => {
  let release;
  fetchImpl = () => new Promise(r => { release = () => r(imageResponse()); });
  const p1 = run(req()); // occupies slot, hangs upstream
  await new Promise(r => setImmediate(r));
  // duplicate same IP+prompt while in flight -> 409, no extra upstream
  const dup = await run(req());
  assert.equal(dup.statusCode, 409);
  assert.equal(upstream().length, 1);
  release();
  const first = await p1;
  assert.equal(first.statusCode, 200);
  assert.equal(handler._test.state().inFlight, 0, "slot released");
});

test("A19 concurrency cap: 5th simultaneous -> 429", async () => {
  const releases = [];
  fetchImpl = () => new Promise(r => releases.push(() => r(imageResponse())));
  const pending = [0, 1, 2, 3].map(i =>
    run(req({ headers: { "x-forwarded-for": "10.1.0." + i }, body: { prompt: "concurrent " + i } })));
  await new Promise(r => setImmediate(r));
  const fifth = await run(req({ headers: { "x-forwarded-for": "10.1.0.9" }, body: { prompt: "fifth one" } }));
  assert.equal(fifth.statusCode, 429);
  assert.equal(upstream().length, 4);
  releases.forEach(f => f());
  const done = await Promise.all(pending);
  assert.ok(done.every(r => r.statusCode === 200));
});

test("A20 durable Upstash limiter: configured+limited -> 429 zero upstream; ok -> proceeds", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  fetchImpl = async (url) => String(url).includes("redis.example")
    ? { ok: true, status: 200, json: async () => ({ result: [0, 0, 1, 0] }) }
    : imageResponse();
  let res = await run(req());
  assert.equal(res.statusCode, 429);
  assert.equal(upstream().length, 0);
  assert.equal(calls.filter(c => c.url.includes("redis.example")).length, 1);
  const evalBody = JSON.parse(calls[0].opts.body);
  assert.equal(evalBody[0], "EVAL");
  // now allowed
  handler._test.reset(); calls = [];
  fetchImpl = async (url, opts) => String(url).includes("redis.example")
    ? { ok: true, status: 200, json: async () => ({ result: JSON.parse(opts.body)[2] === 1 ? [1, 1] : [1, 0, 1, 0] }) }
    : imageResponse();
  res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(upstream().length, 1);
});

test("A21 durable limiter configured but unreachable -> fail closed 503, zero upstream", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  fetchImpl = async (url) => {
    if (String(url).includes("redis.example")) throw new Error("ECONNREFUSED");
    return imageResponse();
  };
  const res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(upstream().length, 0);
});

test("A22 no API key -> 503 zero upstream; owner 'printilo' env var accepted", async () => {
  delete process.env.GEMINI_API_KEY;
  let res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(upstream().length, 0);
  process.env.printilo = "owner-var-key";
  res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(upstream()[0].opts.headers["x-goog-api-key"], "owner-var-key");
});

test("A47 owner 'printilonee' Tier 1 var preferred over stale 'printilo' var", async () => {
  // 2026-12-25: new billing key was added as printilonee, not replacing
  // printilo, so production kept using the old quota-dead key.
  delete process.env.GEMINI_API_KEY;
  process.env.printilo = "stale-key";
  process.env.printilonee = "tier1-key";
  const res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(upstream()[0].opts.headers["x-goog-api-key"], "tier1-key");
});

test("A23 upstream quota 429 on every model -> 503 + Retry-After; bad mime -> 502", async () => {
  // Gemini quota is per model: 429 falls through the bounded model list,
  // upstream_quota only when all models are exhausted (2026-12-25 fix).
  fetchImpl = async () => statusResponse(429);
  let res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "upstream_quota");
  assert.ok(res.headers["retry-after"]);
  assert.equal(upstream().length, 4, "429 tries each model once, bounded");
  handler._test.reset(); calls = [];
  let n = 0;
  fetchImpl = async () => (++n === 1 ? statusResponse(429) : imageResponse());
  res = await run(req());
  assert.equal(res.statusCode, 200, "first model 429, fallback model succeeds");
  assert.equal(upstream().length, 2);
  assert.match(res.headers["x-printilo-model"], /flash-image/);
  handler._test.reset(); calls = [];
  fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "text/html", data: IMG_B64 } }] } }] }),
  });
  res = await run(req());
  assert.equal(res.statusCode, 502);
});

test("A24 raw stream body: valid JSON 200; malformed -> 400 JSON error; oversize stream -> 413", async () => {
  const { Readable } = require("node:stream");
  function streamReq(raw) {
    const r = Readable.from([Buffer.from(raw)]);
    r.method = "POST";
    r.headers = { origin: "https://shopprintilo.com", "content-type": "application/json", "x-forwarded-for": "203.0.113.7" };
    return r;
  }
  let res = await run(streamReq(JSON.stringify({ prompt: "a red fox" })));
  assert.equal(res.statusCode, 200);
  res = await run(streamReq("not json{"));
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, "Invalid JSON");
  res = await run(streamReq(JSON.stringify({ prompt: "x".repeat(9000) })));
  assert.equal(res.statusCode, 413);
  assert.equal(upstream().length, 1);
});

test("A25 throwing req.body getter (Vercel lazy parser) -> 400 JSON, no throw, zero upstream", async () => {
  const r = req();
  Object.defineProperty(r, "body", { get() { throw new SyntaxError("bad json"); } });
  const res = await run(r);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, "Invalid JSON");
  assert.equal(upstream().length, 0);
});

test("A26 x-real-ip wins over spoofable x-forwarded-for for rate-limit keying", async () => {
  process.env.PRINTILO_RATE_PER_IP_HOUR = "1";
  let res = await run(req({ headers: { "x-real-ip": "198.51.100.1", "x-forwarded-for": "1.1.1.1" }, body: { prompt: "first design" } }));
  assert.equal(res.statusCode, 200);
  // Same real IP, different forged XFF: still limited.
  res = await run(req({ headers: { "x-real-ip": "198.51.100.1", "x-forwarded-for": "2.2.2.2" }, body: { prompt: "second design" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(upstream().length, 1);
});

// ---- P0 2026-12-25: durable/budget/alerts/session/no-retry/health ----

test("A27 require-durable with no KV -> fail closed 503 loud code, zero upstream; OPTIONS still 204", async () => {
  process.env.PRINTILO_REQUIRE_DURABLE_LIMITER = "1";
  const res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "durable_limiter_required");
  assert.equal(upstream().length, 0);
  const pre = await run(req({ method: "OPTIONS" }));
  assert.equal(pre.statusCode, 204);
  // flag off (default): generation path unaffected by absent KV
  delete process.env.PRINTILO_REQUIRE_DURABLE_LIMITER;
  handler._test.reset();
  const ok = await run(req());
  assert.equal(ok.statusCode, 200);
});

test("A28 in-instance daily budget: cap admitted, next -> 503 budget + Retry-After, zero extra upstream", async () => {
  process.env.PRINTILO_DAILY_BUDGET = "2";
  for (let i = 0; i < 2; i++) {
    const res = await run(req({ body: { prompt: "budget design " + i } }));
    assert.equal(res.statusCode, 200);
  }
  const res = await run(req({ body: { prompt: "over budget design" } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "daily_budget_exhausted");
  assert.ok(Number(res.headers["retry-after"]) >= 60);
  assert.equal(upstream().length, 2);
});

test("A29 shared Redis counter survives instance reset (simulated scale-out); budget enforced globally", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  process.env.PRINTILO_DAILY_BUDGET = "2";
  // Stateful fake Redis honouring the Lua contract: cooldown check,
  // increment ip/global/daily/user-day, rollback + code 2 over budget,
  // code 4 over free allowance, code 0 over rate, else {1, daily, user}.
  const store = new Map();
  fetchImpl = async (url, opts) => {
    if (!String(url).includes("redis.example")) return imageResponse();
    const body = JSON.parse(opts.body);
    assert.equal(body[0], "EVAL");
    if (body[2] === 1 && String(body[3]).startsWith("printilo:daily:")) { // per-attempt reservation
      const cap = Number(body[4]); const cur = store.get(body[3]) || 0;
      if (cur >= cap) return { ok: true, status: 200, json: async () => ({ result: [2, cur] }) };
      store.set(body[3], cur + 1);
      return { ok: true, status: 200, json: async () => ({ result: [1, cur + 1] }) };
    }
    if (body[2] === 1) { // refund user-day
      const k = body[3]; const v = store.get(k) || 0;
      if (v > 0) store.set(k, v - 1);
      return { ok: true, status: 200, json: async () => ({ result: Math.max(0, v - 1) }) };
    }
    assert.equal(body[2], 4, "four keys: ip, global, user-day, cooldown");
    assert.match(body[5], /^printilo:userday:[0-9a-f]{32}:\d{4}-\d{2}-\d{2}$/);
    const keys = body.slice(3, 6);
    const [perIp, global, , , freePerDay] = body.slice(7).map(Number);
    const vals = keys.map(k => { const v = (store.get(k) || 0) + 1; store.set(k, v); return v; });
    const rollback = () => keys.forEach(k => store.set(k, store.get(k) - 1));
    if (vals[2] > freePerDay) { rollback(); return { ok: true, status: 200, json: async () => ({ result: [4, 0, vals[2] - 1, 0] }) }; }
    if (vals[0] > perIp || vals[1] > global) { rollback(); return { ok: true, status: 200, json: async () => ({ result: [0, 0, vals[2] - 1, 0] }) }; }
    return { ok: true, status: 200, json: async () => ({ result: [1, 0, vals[2], 0] }) };
  };
  let res = await run(req({ body: { prompt: "shared one" } }));
  assert.equal(res.statusCode, 200);
  handler._test.reset(); // new instance: local state gone, Redis persists
  res = await run(req({ body: { prompt: "shared two" } }));
  assert.equal(res.statusCode, 200);
  handler._test.reset();
  res = await run(req({ body: { prompt: "shared three over budget" } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "daily_budget_exhausted");
  assert.equal(upstream().length, 2, "third request never reached upstream");
});

test("A30 alert webhook: 80% budget fires once, payload has no prompt/key; webhook failure never breaks request", async () => {
  process.env.PRINTILO_DAILY_BUDGET = "5";
  process.env.PRINTILO_ALERT_WEBHOOK_URL = "https://alerts.example.invalid/hook";
  const alerts = [];
  fetchImpl = async (url, opts) => {
    if (String(url).includes("alerts.example")) { alerts.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({}) }; }
    return imageResponse();
  };
  for (let i = 0; i < 5; i++) {
    const res = await run(req({ body: { prompt: "alert design " + i } }));
    assert.equal(res.statusCode, 200);
  }
  assert.equal(alerts.length, 1, "deduped per event per day");
  assert.equal(alerts[0].event, "daily_budget_80pct");
  assert.equal(alerts[0].dailyBudget, 5);
  assert.ok(!JSON.stringify(alerts[0]).includes("alert design"), "no prompt in alert");
  assert.ok(!JSON.stringify(alerts[0]).includes("test-key"), "no key in alert");
  // failing webhook: request still succeeds
  handler._test.reset(); calls = [];
  process.env.PRINTILO_DAILY_BUDGET = "1";
  fetchImpl = async (url) => {
    if (String(url).includes("alerts.example")) throw new Error("down");
    return imageResponse();
  };
  const res = await run(req({ body: { prompt: "webhook down design" } }));
  assert.equal(res.statusCode, 200);
});

test("A31 session proof optional mode: absent ok, valid ok, invalid/expired -> 401 zero upstream", async () => {
  process.env.PRINTILO_SESSION_SECRET = "test-session-secret-not-real";
  let res = await run(req());
  assert.equal(res.statusCode, 200, "migration: absent token still allowed");
  const token = handler._test.mintSessionToken("test-session-secret-not-real", 600);
  res = await run(req({ headers: { "x-printilo-session": token }, body: { prompt: "token design" } }));
  assert.equal(res.statusCode, 200);
  const before = upstream().length;
  res = await run(req({ headers: { "x-printilo-session": token + "x" }, body: { prompt: "bad token design" } }));
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "session_invalid");
  const expired = handler._test.mintSessionToken("test-session-secret-not-real", -10);
  res = await run(req({ headers: { "x-printilo-session": expired }, body: { prompt: "expired design" } }));
  assert.equal(res.statusCode, 401);
  const forged = handler._test.mintSessionToken("wrong-secret", 600);
  res = await run(req({ headers: { "x-printilo-session": forged }, body: { prompt: "forged design" } }));
  assert.equal(res.statusCode, 401);
  assert.equal(upstream().length, before, "invalid tokens never reach upstream");
});

test("A32 session proof required mode: missing -> 401; valid -> 200; require without secret -> 503 fail closed", async () => {
  process.env.PRINTILO_SESSION_SECRET = "test-session-secret-not-real";
  process.env.PRINTILO_REQUIRE_SESSION_TOKEN = "1";
  let res = await run(req());
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "session_required");
  assert.equal(upstream().length, 0);
  const token = handler._test.mintSessionToken("test-session-secret-not-real", 600);
  res = await run(req({ headers: { "x-printilo-session": token } }));
  assert.equal(res.statusCode, 200);
  delete process.env.PRINTILO_SESSION_SECRET;
  handler._test.reset(); calls = [];
  res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "session_not_configured");
  assert.equal(upstream().length, 0);
});

test("A33 no-retry semantics: upstream 403 -> 503 auth, 422 -> 422, each exactly 1 upstream call", async () => {
  fetchImpl = async () => statusResponse(403);
  let res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "upstream_auth_error");
  assert.equal(upstream().length, 1);
  handler._test.reset(); calls = [];
  fetchImpl = async () => statusResponse(422);
  res = await run(req());
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, "upstream_rejected");
  assert.equal(upstream().length, 1);
});

test("A34 error codes present + origin gate still first (403 code, zero upstream even with valid token)", async () => {
  process.env.PRINTILO_SESSION_SECRET = "test-session-secret-not-real";
  process.env.PRINTILO_REQUIRE_SESSION_TOKEN = "1";
  const token = handler._test.mintSessionToken("test-session-secret-not-real", 600);
  const res = await run(req({ headers: { origin: "https://evil.example.com", "x-printilo-session": token } }));
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "origin_not_allowed");
  assert.equal(upstream().length, 0);
});

test("A35 health endpoint: GET modes without secrets, POST -> 405", async () => {
  const health = require("../api/health.js");
  let res = mockRes();
  await health({ method: "GET", headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.durableLimiter, "not_configured");
  assert.equal(res.body.sessionProof, "off");
  assert.equal(res.body.aiConfigured, true);
  assert.ok(!JSON.stringify(res.body).includes("test-key"), "no secret values");
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  process.env.PRINTILO_REQUIRE_DURABLE_LIMITER = "1";
  res = mockRes();
  await health({ method: "GET", headers: {} }, res);
  assert.equal(res.body.durableLimiter, "configured");
  assert.equal(res.body.requireDurableLimiter, true);
  assert.ok(!JSON.stringify(res.body).includes("test-token"));
  res = mockRes();
  await health({ method: "POST", headers: {} }, res);
  assert.equal(res.statusCode, 405);
});

// ---- Per-user restriction (owner order 2026-12-25) ----

test("A36 restriction defaults: 5 free/IP/day + 20s cooldown, visible in health", async () => {
  delete process.env.PRINTILO_FREE_PER_IP_DAY;
  delete process.env.PRINTILO_COOLDOWN_SECONDS;
  const status = handler._test.configStatus();
  assert.equal(status.freePerIpDay, 5);
  assert.equal(status.cooldownSeconds, 20);
  assert.equal(status.perIpHour, 20);
});

test("A37 per-user daily free cap: cap admitted, next -> 429 user_daily_limit, other IP unaffected", async () => {
  process.env.PRINTILO_FREE_PER_IP_DAY = "2";
  let res = await run(req({ body: { prompt: "free design one" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["x-printilo-free-limit"], "2");
  assert.equal(res.headers["x-printilo-free-remaining"], "1");
  res = await run(req({ body: { prompt: "free design two" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["x-printilo-free-remaining"], "0");
  res = await run(req({ body: { prompt: "free design three" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "user_daily_limit");
  assert.match(res.body.error, /2 free AI designs/);
  assert.ok(Number(res.headers["retry-after"]) >= 60, "retry at UTC midnight");
  assert.equal(res.headers["x-printilo-free-remaining"], "0");
  assert.equal(upstream().length, 2, "blocked request never reaches upstream");
  res = await run(req({ headers: { "x-forwarded-for": "198.51.100.9" }, body: { prompt: "other user design" } }));
  assert.equal(res.statusCode, 200, "cap is per user/IP, not global");
});

test("A38 cooldown: immediate retry -> 429 cooldown, no upstream, burns no free try", async () => {
  process.env.PRINTILO_FREE_PER_IP_DAY = "2";
  process.env.PRINTILO_COOLDOWN_SECONDS = "1";
  let res = await run(req({ body: { prompt: "cooldown design one" } }));
  assert.equal(res.statusCode, 200);
  res = await run(req({ body: { prompt: "cooldown design two" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "cooldown");
  assert.ok(Number(res.headers["retry-after"]) >= 1);
  assert.equal(upstream().length, 1);
  // different IP is not cooling down
  res = await run(req({ headers: { "x-forwarded-for": "198.51.100.9" }, body: { prompt: "other user design" } }));
  assert.equal(res.statusCode, 200);
  // after the cooldown the same user can use their second free try:
  // the cooldown rejection did not burn it
  await new Promise(r => setTimeout(r, 1100));
  res = await run(req({ body: { prompt: "cooldown design two" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["x-printilo-free-remaining"], "0");
});

test("A39 upstream failure does not burn a free try (quota/auth errors refund)", async () => {
  process.env.PRINTILO_FREE_PER_IP_DAY = "1";
  fetchImpl = async () => statusResponse(403);
  let res = await run(req({ body: { prompt: "will fail upstream" } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "upstream_auth_error");
  fetchImpl = async () => imageResponse();
  res = await run(req({ body: { prompt: "now it works" } }));
  assert.equal(res.statusCode, 200, "free try survived the upstream failure");
  assert.equal(res.headers["x-printilo-free-remaining"], "0");
  res = await run(req({ body: { prompt: "one too many" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "user_daily_limit");
});

test("A40 parallel same-IP requests cannot overshoot the free cap (reservation)", async () => {
  process.env.PRINTILO_FREE_PER_IP_DAY = "1";
  let release;
  fetchImpl = () => new Promise(r => { release = () => r(imageResponse()); });
  const p1 = run(req({ body: { prompt: "parallel design one" } }));
  await new Promise(r => setImmediate(r));
  const second = await run(req({ body: { prompt: "parallel design two" } }));
  assert.equal(second.statusCode, 429);
  assert.equal(second.body.code, "user_daily_limit");
  assert.equal(upstream().length, 1);
  release();
  assert.equal((await p1).statusCode, 200);
});

test("A41 durable limiter: user_daily + cooldown verdicts, refund on upstream failure", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  process.env.PRINTILO_FREE_PER_IP_DAY = "1";
  process.env.PRINTILO_COOLDOWN_SECONDS = "20";
  const store = new Map(); const cooldownUntil = new Map(); const refunds = [];
  let upstreamFails = false;
  fetchImpl = async (url, opts) => {
    if (!String(url).includes("redis.example")) {
      return upstreamFails ? statusResponse(403) : imageResponse();
    }
    const body = JSON.parse(opts.body);
    if (body[2] === 1 && String(body[3]).startsWith("printilo:daily:")) { // reservation, not refund
      const cap = Number(body[4]); const cur = store.get(body[3]) || 0;
      if (cur >= cap) return { ok: true, status: 200, json: async () => ({ result: [2, cur] }) };
      store.set(body[3], cur + 1);
      return { ok: true, status: 200, json: async () => ({ result: [1, cur + 1] }) };
    }
    if (body[2] === 1) { // refund
      refunds.push(body[3]);
      const v = store.get(body[3]) || 0;
      if (v > 0) store.set(body[3], v - 1);
      return { ok: true, status: 200, json: async () => ({ result: Math.max(0, v - 1) }) };
    }
    const keys = body.slice(3, 6); const cooldownKey = body[6];
    const [perIp, global, , , freePerDay, cooldownSec] = body.slice(7).map(Number);
    const leftMs = (cooldownUntil.get(cooldownKey) || 0) - Date.now();
    if (cooldownSec > 0 && leftMs > 0) {
      return { ok: true, status: 200, json: async () => ({ result: [3, 0, store.get(keys[2]) || 0, leftMs] }) };
    }
    const vals = keys.map(k => { const v = (store.get(k) || 0) + 1; store.set(k, v); return v; });
    const rollback = () => keys.forEach(k => store.set(k, store.get(k) - 1));
    if (vals[2] > freePerDay) { rollback(); return { ok: true, status: 200, json: async () => ({ result: [4, 0, vals[2] - 1, 0] }) }; }
    if (vals[0] > perIp || vals[1] > global) { rollback(); return { ok: true, status: 200, json: async () => ({ result: [0, 0, vals[2] - 1, 0] }) }; }
    if (cooldownSec > 0) cooldownUntil.set(cooldownKey, Date.now() + cooldownSec * 1000);
    return { ok: true, status: 200, json: async () => ({ result: [1, 0, vals[2], 0] }) };
  };
  // 1st: admitted, upstream fails -> free try refunded in Redis
  upstreamFails = true;
  let res = await run(req({ body: { prompt: "durable will fail" } }));
  assert.equal(res.statusCode, 503);
  assert.equal(refunds.length, 1, "refund issued for the failed generation");
  assert.match(refunds[0], /^printilo:userday:/);
  // immediate retry: cooldown (set on admission) blocks before upstream
  upstreamFails = false;
  res = await run(req({ body: { prompt: "durable retry too soon" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "cooldown");
  assert.ok(Number(res.headers["retry-after"]) >= 1);
  // clear cooldown (simulate expiry): refunded free try is usable again,
  // across an instance reset (shared Redis state)
  cooldownUntil.clear();
  handler._test.reset();
  res = await run(req({ body: { prompt: "durable succeeds" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["x-printilo-free-remaining"], "0");
  // next day-cap hit: cooldown cleared, free allowance exhausted
  cooldownUntil.clear();
  res = await run(req({ body: { prompt: "durable over free cap" } }));
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "user_daily_limit");
});

// ---- Monetary hard cap / per-attempt reservation (audit 2026-12-25) ----
test("A42 budget=1 -> exactly ONE provider attempt even when every model 429s", async () => {
  process.env.PRINTILO_DAILY_BUDGET = "1";
  fetchImpl = async () => statusResponse(429);
  const res = await run(req());
  assert.equal(upstream().length, 1, "one request must not fan out to 4 attempts under budget 1");
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "daily_budget_exhausted");
});
test("A43 spend cap pence binds: 25p cap / 10p per attempt -> 2 attempts max", async () => {
  process.env.PRINTILO_DAILY_SPEND_CAP_PENCE = "25";
  process.env.PRINTILO_COST_PER_ATTEMPT_PENCE = "10";
  fetchImpl = async () => statusResponse(500);
  const res = await run(req());
  assert.equal(upstream().length, 2);
  assert.equal(res.body.code, "daily_budget_exhausted");
  const st = handler._test.configStatus();
  assert.equal(st.effectiveDailyAttemptCap, 2);
  assert.equal(st.dailySpendCapPence, 25);
  assert.equal(st.spendReservation, "per_attempt_hard_cap");
});
test("A44 defaults: GBP20 cap, 10p reservation -> 200 attempts/day effective", async () => {
  const st = handler._test.configStatus();
  assert.equal(st.dailySpendCapPence, 2000);
  assert.equal(st.costPerAttemptPence, 10);
  assert.equal(st.effectiveDailyAttemptCap, 200);
  assert.equal(st.maxAttemptsPerRequest, 4);
});
test("A45 max attempts per request env caps model fan-out; failed attempts still reserved", async () => {
  process.env.PRINTILO_MAX_ATTEMPTS_PER_REQUEST = "2";
  process.env.PRINTILO_DAILY_BUDGET = "3";
  fetchImpl = async () => statusResponse(500);
  let res = await run(req({ body: { prompt: "fanout design one" } }));
  assert.equal(upstream().length, 2);
  res = await run(req({ body: { prompt: "fanout design two" } }));
  assert.equal(upstream().length, 3, "third attempt reserved, fourth blocked by hard cap");
  assert.equal(res.body.code, "daily_budget_exhausted");
});
test("A46 gateway fallback: off by default; on -> one reserved gateway attempt after Gemini quota", async () => {
  fetchImpl = async (url) => String(url).includes("ai-gateway")
    ? { ok: true, status: 200, json: async () => ({ data: [{ b64_json: IMG_B64 }] }) }
    : statusResponse(429);
  let res = await run(req({ body: { prompt: "gateway off design" } }));
  assert.equal(res.statusCode, 503);
  assert.equal(calls.filter(c => c.url.includes("ai-gateway")).length, 0, "gateway never called while flag off");
  handler._test.reset(); calls = [];
  process.env.PRINTILO_GATEWAY_FALLBACK = "1";
  process.env.AI_GATEWAY_API_KEY = "test-gateway-key-not-real";
  res = await run(req({ body: { prompt: "gateway on design" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(calls.filter(c => c.url.includes("ai-gateway")).length, 1);
  assert.equal(handler._test.state().dailyCount, 5, "4 Gemini attempts + 1 gateway attempt all reserved");
  delete process.env.PRINTILO_GATEWAY_FALLBACK;
  delete process.env.AI_GATEWAY_API_KEY;
});
