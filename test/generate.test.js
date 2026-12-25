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
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
  delete process.env.PRINTILO_MODEL_TIMEOUT_MS; delete process.env.PRINTILO_TOTAL_TIMEOUT_MS;
  delete process.env.PRINTILO_RATE_PER_IP_HOUR; delete process.env.PRINTILO_RATE_GLOBAL_HOUR;
  delete process.env.PRINTILO_MAX_CONCURRENCY;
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

test("A13 per-model timeout aborts via AbortController; total deadline bounds both models", async () => {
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
  assert.equal(upstream().length, 2, "both models attempted within deadline");
  assert.ok(upstream().every(c => c.opts.signal instanceof AbortSignal));
  assert.equal(aborts, 2);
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

test("A15 fallback: 500 on model 1 -> success on model 2; 400 -> no retry", async () => {
  let n = 0;
  fetchImpl = async () => (++n === 1 ? statusResponse(500) : imageResponse());
  let res = await run(req());
  assert.equal(res.statusCode, 200);
  assert.equal(upstream().length, 2);
  assert.match(res.headers["x-printilo-model"], /flash-image/);
  handler._test.reset(); calls = [];
  fetchImpl = async () => statusResponse(400);
  res = await run(req());
  assert.equal(res.statusCode, 502);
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
    ? { ok: true, status: 200, json: async () => ({ result: 0 }) }
    : imageResponse();
  let res = await run(req());
  assert.equal(res.statusCode, 429);
  assert.equal(upstream().length, 0);
  assert.equal(calls.filter(c => c.url.includes("redis.example")).length, 1);
  const evalBody = JSON.parse(calls[0].opts.body);
  assert.equal(evalBody[0], "EVAL");
  // now allowed
  handler._test.reset(); calls = [];
  fetchImpl = async (url) => String(url).includes("redis.example")
    ? { ok: true, status: 200, json: async () => ({ result: 1 }) }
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

test("A23 upstream quota 429 on both models -> 503 + Retry-After; bad mime -> 502", async () => {
  fetchImpl = async () => statusResponse(429);
  let res = await run(req());
  assert.equal(res.statusCode, 503);
  assert.ok(res.headers["retry-after"]);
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
