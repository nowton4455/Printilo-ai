"use strict";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const A = require("../lib/automation.js");

const ENV = { SHOPIFY_WEBHOOK_SECRET: "s", PRINTIFY_API_TOKEN: "p", RESEND_API_KEY: "r",
  PRINTILO_PROOF_SECRET: "proof", SHOPIFY_ADMIN_TOKEN: "a" };
const VARIANT = Object.keys(A.MAPPING)[0];

function mockFetch(calls, over = {}) {
  return async (url, opts = {}) => {
    calls.push({ url, opts });
    if (over.fail && url.includes(over.fail))
      return { ok: false, status: over.failStatus || 500, json: async () => ({}) };
    const json = async () => {
      if (url.includes("upstash.example")) {
        const cmd = JSON.parse(opts.body);
        if (cmd[0] === "SET") return { result: over.kvDuplicate ? null : "OK" };
        return { result: 1 };
      }
      if (url.includes("/uploads/")) return { id: "up1" };
      if (url.includes("/products.json") && opts.method === "POST") return { id: "draft1" };
      if (url.includes("/products.json")) return { data: over.existingDrafts || [] };
      if (url.includes("/products/draft1")) return { external: null, images: [
        { variant_ids: [A.MAPPING[VARIANT][2]], src: "https://images.printify.com/mockup/x/front.jpg?camera_label=front" }] };
      if (url.includes("resend.com")) return { id: "mail1" };
      if (url.includes("graphql")) return { data: { order: { name: "#1", email: "c@x.uk", tags: over.orderTags || [],
        shippingAddress: { firstName: "A", lastName: "B", address1: "1 St", city: "Bury", zip: "IP33 2BU", countryCode: "GB" } },
        tagsAdd: { node: { id: "gid://shopify/Order/123" }, userErrors: [] },
        orderCancel: { job: { id: "j" }, orderCancelUserErrors: [] } } };
      if (url.includes("/orders.json")) return { id: "po1" };
      if (url.includes("send_to_production")) return {};
      return {};
    };
    return { ok: true, status: 200, json };
  };
}
const order = { id: 123, name: "#1007", email: "c@x.uk", financial_status: "paid", total_price: "44.98",
  line_items: [{ title: "Design Your Own Hoodie", variant_id: +VARIANT,
    properties: [{ name: "_Design artwork", value: "https://cdn.shopify.com/art.png" },
                 { name: "_Design preview", value: "https://cdn.shopify.com/composite.png" }] }] };

test("hmac verify", () => {
  const raw = Buffer.from("{}");
  const h = crypto.createHmac("sha256", "s").update(raw).digest("base64");
  assert.equal(A.verifyShopifyHmac(raw, h, "s"), true);
  assert.equal(A.verifyShopifyHmac(raw, h, "wrong"), false);
});
test("paid order -> printify mockup -> resend proof mail with yes/no", async () => {
  const calls = [];
  const r = await A.handlePaidOrder(mockFetch(calls), ENV, order);
  assert.equal(r.status, 200);
  const mail = calls.find(c => c.url.includes("resend.com"));
  const body = JSON.parse(mail.opts.body);
  assert.match(body.html, /images\.printify\.com\/mockup/);
  assert.match(body.html, /Yes, print it/);
  assert.match(body.html, /No, cancel my order/);
  assert.doesNotMatch(body.html, /composite\.png/);
  assert.equal(body.from, "Printilo <proofs@shopprintilo.com>");
});
test("missing artwork fails safe, no mail", async () => {
  const calls = [];
  const o = JSON.parse(JSON.stringify(order));
  o.line_items[0].properties = [{ name: "_Design preview", value: "https://x/c.png" }];
  const r = await A.handlePaidOrder(mockFetch(calls), ENV, o);
  assert.equal(r.status, 422);
  assert.equal(calls.length, 0);
});
test("builder properties: _Design artwork + placement JSON are picked exactly", () => {
  const o = JSON.parse(JSON.stringify(order));
  o.line_items[0].properties = [
    { name: "_Design artwork", value: "https://cdn.shopify.com/raw.png" },
    { name: "_Design placement", value: '{"x":0.5,"y":0.42,"scale":0.45}' },
    { name: "_Design preview", value: "https://cdn.shopify.com/composite.png" }];
  const picked = A.pickDyoLine(o);
  assert.equal(picked.artwork, "https://cdn.shopify.com/raw.png");
  assert.deepEqual(picked.placement, { x: 0.5, y: 0.42, scale: 0.45 });
});
test("pre-patch fallback: Upload design file + text placement, never composite", async () => {
  const calls = [];
  const o = JSON.parse(JSON.stringify(order));
  o.line_items[0].properties = [
    { name: "Upload design file", value: "https://cdn.shopify.com/uploaded.png" },
    { name: "_Preview placement", value: "x 60%, y 35%, width 55%" },
    { name: "_Design preview", value: "https://cdn.shopify.com/composite.png" }];
  const picked = A.pickDyoLine(o);
  assert.equal(picked.artwork, "https://cdn.shopify.com/uploaded.png");
  assert.deepEqual(picked.placement, { x: 0.6, y: 0.35, scale: 0.55 });
  const r = await A.handlePaidOrder(mockFetch(calls), ENV, o);
  assert.equal(r.status, 200);
  const up = calls.find(c => c.url.includes("/uploads/"));
  assert.match(up.opts.body, /uploaded\.png/);
  assert.doesNotMatch(up.opts.body, /composite\.png/);
});
test("missing credentials fail-closed 503", async () => {
  const r = await A.handlePaidOrder(mockFetch([]), {}, order);
  assert.equal(r.status, 503);
  assert.ok(r.body.missing.includes("RESEND_API_KEY"));
});
test("yes -> printify order + production; no -> shopify cancel", async () => {
  const calls = [];
  const yes = await A.handleProofAction(mockFetch(calls), ENV,
    { event: "proof_confirmed", order: "123", draftId: "draft1", variant: A.MAPPING[VARIANT][2] });
  assert.equal(yes.status, 200);
  assert.ok(calls.some(c => c.url.includes("send_to_production")));
  const no = await A.handleProofAction(mockFetch(calls), ENV, { event: "proof_rejected", order: "123" });
  assert.equal(no.status, 200);
});

// ---- Idempotency (webhook retries) ----
const KV_ENV = { ...ENV, UPSTASH_REDIS_REST_URL: "https://upstash.example", UPSTASH_REDIS_REST_TOKEN: "kv" };
const clone = o => JSON.parse(JSON.stringify(o));

test("dedupe key deterministic per order+design, changes with artwork", () => {
  const k1 = A.dedupeKey(order, A.pickDyoLine(order));
  const k2 = A.dedupeKey(clone(order), A.pickDyoLine(clone(order)));
  assert.equal(k1, k2);
  const o = clone(order);
  o.line_items[0].properties[0].value = "https://cdn.shopify.com/other.png";
  assert.notEqual(A.dedupeKey(o, A.pickDyoLine(o)), k1);
});
test("duplicate via payload order tag: skipped, zero side-effect calls", async () => {
  const calls = [];
  const o = clone(order); o.tags = "printilo-proof-sent, printilo-draft-draft1";
  const r = await A.handlePaidOrder(mockFetch(calls), ENV, o);
  assert.equal(r.status, 200);
  assert.equal(r.body.skipped, "duplicate");
  assert.equal(r.body.via, "order-tag-payload");
  assert.equal(calls.length, 0);
});
test("duplicate via Admin tag read: skipped before draft/mail", async () => {
  const calls = [];
  const r = await A.handlePaidOrder(mockFetch(calls, { orderTags: ["printilo-proof-sent"] }), ENV, clone(order));
  assert.equal(r.body.via, "order-tag-admin");
  assert.ok(!calls.some(c => c.url.includes("printify.com") || c.url.includes("resend.com")));
});
test("successful run tags order + deterministic draft title/file + resend idempotency key", async () => {
  const calls = [];
  const o = clone(order); o.created_at = "2026-12-26T05:00:00Z";
  const r = await A.handlePaidOrder(mockFetch(calls), ENV, o);
  assert.equal(r.status, 200);
  const key = r.body.dedupeKey;
  const create = calls.find(c => c.url.includes("/products.json") && c.opts.method === "POST");
  assert.match(create.opts.body, new RegExp("\\[printilo:" + key + "\\]"));
  const up = calls.find(c => c.url.includes("/uploads/"));
  assert.match(up.opts.body, new RegExp("printilo-" + key + "\\.png"));
  const mail = calls.find(c => c.url.includes("resend.com"));
  assert.equal(mail.opts.headers["Idempotency-Key"], "printilo-proof/123/" + key);
  const tagCall = calls.find(c => c.url.includes("graphql") && c.opts.body.includes("tagsAdd"));
  assert.ok(tagCall && tagCall.opts.body.includes("printilo-proof-sent"));
});
test("retry reuses existing deterministic draft, no second product create", async () => {
  const key = A.dedupeKey(order, A.pickDyoLine(order));
  const calls = [];
  const envNoAdmin = { ...ENV }; delete envNoAdmin.SHOPIFY_ADMIN_TOKEN;
  const r = await A.handlePaidOrder(mockFetch(calls,
    { existingDrafts: [{ id: "draft1", title: `Printilo proof mockup - #1007 [printilo:${key}] (do not publish)` }] }),
    envNoAdmin, clone(order));
  assert.equal(r.status, 200);
  assert.equal(r.body.draftReused, true);
  assert.ok(!calls.some(c => c.url.includes("/products.json") && c.opts.method === "POST"));
  assert.ok(!calls.some(c => c.url.includes("/uploads/")));
});
test("KV claim duplicate: skipped, no draft/mail", async () => {
  const calls = [];
  const r = await A.handlePaidOrder(mockFetch(calls, { kvDuplicate: true }), KV_ENV, clone(order));
  assert.equal(r.body.via, "kv-claim");
  assert.ok(!calls.some(c => c.url.includes("printify.com") || c.url.includes("resend.com")));
});
test("KV claim released on downstream failure so retry can complete", async () => {
  const calls = [];
  await assert.rejects(() => A.handlePaidOrder(
    mockFetch(calls, { fail: "resend.com" }), KV_ENV, clone(order)));
  const kvCmds = calls.filter(c => c.url.includes("upstash.example")).map(c => JSON.parse(c.opts.body)[0]);
  assert.deepEqual(kvCmds, ["SET", "DEL"]);
});
test("resend 409 (key already accepted) counts as already-sent success", async () => {
  const calls = [];
  const r = await A.handlePaidOrder(mockFetch(calls, { fail: "resend.com", failStatus: 409 }), ENV, clone(order));
  assert.equal(r.status, 200);
  assert.equal(r.body.mailDuplicate, true);
});
test("proof action duplicates guarded by tags (yes + no)", async () => {
  const calls = [];
  const yes = await A.handleProofAction(mockFetch(calls, { orderTags: ["printilo-in-production"] }), ENV,
    { event: "proof_confirmed", order: "123", draftId: "draft1", variant: A.MAPPING[VARIANT][2] });
  assert.equal(yes.body.skipped, "duplicate");
  assert.ok(!calls.some(c => c.url.includes("send_to_production")));
  const no = await A.handleProofAction(mockFetch(calls, { orderTags: ["printilo-cancelled"] }), ENV,
    { event: "proof_rejected", order: "123" });
  assert.equal(no.body.skipped, "duplicate");
  assert.ok(!calls.some(c => c.opts.body && c.opts.body.includes("orderCancel(")));
});
