// Printilo webhook automation — sender chosen 2026-12-26: Resend
// (transactional API, free tier, from proofs@shopprintilo.com once the
// domain is verified in Resend). Shopify Flow/Email cannot send a dynamic
// Printify-mockup proof mail; Gmail SMTP needs an app password and is not
// transactional-grade. Fail-closed: any missing credential = 503, no
// partial state, no false confirmation. Manual Muse flow stays fallback.
"use strict";
const crypto = require("crypto");
const { proofEmailHtml, sign } = require("../api/proof.js")._test;
// shopify_variant_id -> [blueprint_id, provider_id, printify_variant_id, price_pence]
// Source: workspace/printilo-fix-2026-12-25/mapping.json (104 DYO variants).
const MAPPING = {"59817816195446":[77,331,32918,2999],"59817816228214":[77,331,32910,2999],"59817816260982":[77,331,42164,2999],"59817816293750":[77,331,32919,2999],"59817816326518":[77,331,32911,2999],"59817816359286":[77,331,42165,2999],"59817816392054":[77,331,32920,2999],"59817816424822":[77,331,32912,2999],"59817816457590":[77,331,42166,2999],"59817816490358":[77,331,32921,2999],"59817816523126":[77,331,32913,2999],"59817816555894":[77,331,42167,2999],"59817816588662":[77,331,32922,2999],"59817816621430":[77,331,32914,2999],"59817816654198":[77,331,42168,2999],"59817816686966":[77,39,32918,3299],"59817816719734":[77,39,32910,3299],"59817816752502":[77,39,42164,3299],"59817816785270":[77,39,32919,3299],"59817816818038":[77,39,32911,3299],"59817816850806":[77,39,42165,3299],"59817816883574":[77,39,32920,3299],"59817816916342":[77,39,32912,3299],"59817816949110":[77,39,42166,3299],"59817816981878":[77,39,32921,3299],"59817817014646":[77,39,32913,3299],"59817817047414":[77,39,42167,3299],"59817817080182":[77,39,32922,3299],"59817817112950":[77,39,32914,3299],"59817817145718":[77,39,42168,3299],"59817815015798":[6,6,12126,1099],"59817815048566":[6,6,12102,1099],"59817815081334":[6,6,11982,1099],"59817815114102":[6,6,12125,1099],"59817815146870":[6,6,12101,1099],"59817815179638":[6,6,11981,1099],"59817815212406":[6,6,12124,1099],"59817815245174":[6,6,12100,1099],"59817815277942":[6,6,11980,1099],"59817815310710":[6,6,12127,1099],"59817815343478":[6,6,12103,1099],"59817815376246":[6,6,11983,1099],"59817815409014":[6,6,12128,1099],"59817815441782":[6,6,12104,1099],"59817815474550":[6,6,11984,1099],"59817815507318":[6,39,12126,1399],"59817815540086":[6,39,12102,1399],"59817815572854":[6,39,11982,1399],"59817815605622":[6,39,12125,1399],"59817815638390":[6,39,12101,1399],"59817815671158":[6,39,11981,1399],"59817815703926":[6,39,12124,1399],"59817815736694":[6,39,12100,1399],"59817815769462":[6,39,11980,1399],"59817815802230":[6,39,12127,1399],"59817815834998":[6,39,12103,1399],"59817815867766":[6,39,11983,1399],"59817815900534":[6,39,12128,1399],"59817815933302":[6,39,12104,1399],"59817815966070":[6,39,11984,1399],"59817817375094":[49,331,25397,2599],"59817817407862":[49,331,25396,2599],"59817817440630":[49,331,25394,2599],"59817817473398":[49,331,25428,2599],"59817817506166":[49,331,25427,2599],"59817817538934":[49,331,25425,2599],"59817817571702":[49,331,25459,2599],"59817817604470":[49,331,25458,2599],"59817817637238":[49,331,25456,2599],"59817817670006":[49,331,25490,2599],"59817817702774":[49,331,25489,2599],"59817817735542":[49,331,25487,2599],"59817817768310":[49,331,25521,2599],"59817817801078":[49,331,25520,2599],"59817817833846":[49,331,25518,2599],"59817817866614":[49,39,25397,2899],"59817817899382":[49,39,25396,2899],"59817817932150":[49,39,25394,2899],"59817817964918":[49,39,25428,2899],"59817817997686":[49,39,25427,2899],"59817818030454":[49,39,25425,2899],"59817818063222":[49,39,25459,2899],"59817818095990":[49,39,25458,2899],"59817818128758":[49,39,25456,2899],"59817818161526":[49,39,25490,2899],"59817818194294":[49,39,25489,2899],"59817818227062":[49,39,25487,2899],"59817818259830":[49,39,25521,2899],"59817818292598":[49,39,25520,2899],"59817818325366":[49,39,25518,2899],"59817818620278":[441,30,62327,899],"59817818653046":[441,30,62328,1199],"59817818685814":[478,1,65216,1099],"59817818718582":[478,1,104692,1399],"59817818947958":[720,6,73426,1299],"59817818980726":[720,6,73428,1299],"59817819013494":[1313,29,101409,1499],"59817819046262":[1920,99,119445,1499],"59817819373942":[804,72,75291,1399],"59817819406710":[804,72,75292,1899],"59817819439478":[804,72,100938,2399],"59817819472246":[282,2,43138,1599],"59817819505014":[282,2,43141,2099],"59817819537782":[282,2,43144,2599]};
const PRINTIFY = "https://api.printify.com/v1";
const SHOP_ID = "30240929";

function timingEq(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function verifyShopifyHmac(rawBody, header, secret) {
  if (!secret || !header) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
  return timingEq(digest, header);
}
function props(line) {
  const o = {};
  for (const p of line.properties || line.customAttributes || []) o[p.name || p.key] = p.value;
  return o;
}
// Pick the DYO line: mapped variant + raw artwork property. The composite
// _Design preview is NEVER used as artwork or proof picture. Fallbacks for
// orders placed before the builder patch (2026-12-26): the raw uploaded /
// AI-cleaned file already rides as "Upload design file" (Shopify CDN URL),
// and placement as the text "_Preview placement" ("x 50%, y 42%, width 45%").
function pickDyoLine(order) {
  for (const line of order.line_items || []) {
    const map = MAPPING[String(line.variant_id)];
    if (!map) continue;
    const p = props(line);
    return { line, map,
      artwork: p["_Design artwork"] || p["Upload design file"] || "",
      placement: parsePlacement(p["_Design placement"], p["_Preview placement"]) };
  }
  return null;
}
function parsePlacement(s, textFallback) {
  try {
    const v = JSON.parse(s || "{}");
    if (v && (v.x !== undefined || v.y !== undefined || v.scale !== undefined))
      return { x: num(v.x, .5), y: num(v.y, .42), scale: num(v.scale, .45) };
  } catch { /* fall through to text form */ }
  const m = /x\s*([\d.]+)%.*y\s*([\d.]+)%.*width\s*([\d.]+)%/i.exec(textFallback || "");
  if (m) return { x: num(m[1] / 100, .5), y: num(m[2] / 100, .42), scale: num(m[3] / 100, .45) };
  return { x: .5, y: .42, scale: .45 };
}
function num(v, d) { return Number.isFinite(+v) ? Math.min(2, Math.max(0, +v)) : d; }

// ---- Idempotency (Shopify webhook retries) -------------------------------
// Shopify retries orders/paid deliveries; unguarded, each retry made a
// fresh Printify draft + proof mail. Layers, strongest first:
//  1. Order tag "printilo-proof-sent": read from the webhook payload itself
//     (works with NO Admin token once any earlier run tagged the order) and
//     authoritatively via GraphQL when SHOPIFY_ADMIN_TOKEN exists; tagsAdd
//     after a successful mail (best-effort: never fails an already-sent mail).
//  2. Durable KV claim (Upstash/Vercel-KV REST, same env pair as the
//     generate limiter): atomic SET NX before any side effect, released on
//     failure so a genuine retry can still complete. Configured but
//     unreachable = fail-closed, same rule as the limiter.
//  3. Deterministic Printify draft: title + upload file_name carry the
//     dedupe key; an existing draft with that key is reused, not recreated
//     (list failure fails open: a spare unpublished draft is harmless, the
//     customer-facing duplicate is the mail, guarded by layers 1/2/4).
//  4. Resend Idempotency-Key (24h window): deterministic per order+design.
//     The proof-token expiry derives from order.created_at so a retry sends
//     a byte-identical payload (same key + different payload = Resend 409,
//     also treated here as already-sent).
// Deliberately NO in-instance seen-set: serverless instances share no
// memory, so it would only give false confidence.
const PROOF_SENT_TAG = "printilo-proof-sent";
const IN_PRODUCTION_TAG = "printilo-in-production";
const CANCELLED_TAG = "printilo-cancelled";
function dedupeKey(order, picked) {
  return crypto.createHash("sha256").update([
    String(order.id), String(picked.line.variant_id), picked.artwork,
    JSON.stringify(picked.placement)].join("|")).digest("hex").slice(0, 16);
}
function orderTags(order) {
  const t = order && order.tags;
  if (Array.isArray(t)) return t.map(String);
  return String(t || "").split(",").map(s => s.trim()).filter(Boolean);
}
function kvConfig(env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "";
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "";
  if (!url || !token) return null;
  let u; try { u = new URL(url); } catch { return { invalid: true }; }
  if (u.protocol !== "https:") return { invalid: true };
  return { url: url.replace(/\/+$/, ""), token };
}
async function kvCommand(fetchImpl, cfg, cmd) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetchImpl(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
      body: JSON.stringify(cmd), signal: ctrl.signal,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("kv " + r.status);
    return body.result;
  } finally { clearTimeout(timer); }
}
// -> "claimed" | "duplicate" | "unconfigured"; throws if KV configured but down.
async function kvClaim(fetchImpl, env, key) {
  const cfg = kvConfig(env);
  if (!cfg) return "unconfigured";
  if (cfg.invalid) throw new Error("kv misconfigured");
  const res = await kvCommand(fetchImpl, cfg,
    ["SET", "printilo:proof:" + key, "1", "NX", "EX", 7 * 24 * 3600]);
  return res === "OK" ? "claimed" : "duplicate";
}
async function kvRelease(fetchImpl, env, key) {
  const cfg = kvConfig(env);
  if (!cfg || cfg.invalid) return;
  try { await kvCommand(fetchImpl, cfg, ["DEL", "printilo:proof:" + key]); }
  catch { console.error("printilo kv claim release failed"); }
}

async function api(fetchImpl, url, opts) {
  const r = await fetchImpl(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(url.split("/").slice(-2).join("/") + " " + r.status);
  return body;
}
function printifyHeaders(env) { return { Authorization: "Bearer " + env.PRINTIFY_API_TOKEN, "Content-Type": "application/json" }; }

async function fetchMockup(fetchImpl, env, draftId, variant) {
  const back = await api(fetchImpl, `${PRINTIFY}/shops/${SHOP_ID}/products/${draftId}.json`, { headers: printifyHeaders(env) });
  if (back.external) throw new Error("proof draft unexpectedly published");
  const imgs = (back.images || []).filter(i => (i.variant_ids || []).includes(variant));
  const front = imgs.find(i => (i.src || "").includes("camera_label=front")) || imgs[0];
  if (!front || !/^https:\/\/images\.printify\.com\/mockup\//.test(front.src)) throw new Error("no Printify front mockup");
  return front.src;
}
// Reuse the deterministic draft from an earlier delivery of the same order
// instead of creating a duplicate. Newest 100 drafts searched; older than
// that, layers 1/2/4 still guard the mail.
async function findExistingDraft(fetchImpl, env, key, variant) {
  let list;
  try {
    list = await api(fetchImpl, `${PRINTIFY}/shops/${SHOP_ID}/products.json?limit=100`,
      { headers: printifyHeaders(env) });
  } catch (e) {
    console.error("printilo draft dedupe list failed", e.message);
    return null;
  }
  const hit = (list.data || []).find(p => String(p.title || "").includes(`[printilo:${key}]`));
  if (!hit) return null;
  return { draftId: hit.id, mockupUrl: await fetchMockup(fetchImpl, env, hit.id, variant), reused: true };
}

async function createMockup(fetchImpl, env, { artwork, map, placement, label, key }) {
  const [blueprint, provider, variant, price] = map;
  const up = await api(fetchImpl, PRINTIFY + "/uploads/images.json", {
    method: "POST", headers: printifyHeaders(env),
    body: JSON.stringify({ file_name: `printilo-${key || "design"}.png`, url: artwork }),
  });
  const prod = await api(fetchImpl, `${PRINTIFY}/shops/${SHOP_ID}/products.json`, {
    method: "POST", headers: printifyHeaders(env),
    body: JSON.stringify({
      title: `Printilo proof mockup - ${label} [printilo:${key || "design"}] (do not publish)`,
      description: "Per-order proof mockup draft. Never publish.",
      blueprint_id: blueprint, print_provider_id: provider,
      variants: [{ id: variant, price, is_enabled: true }],
      print_areas: [{ variant_ids: [variant], placeholders: [{ position: "front",
        images: [{ id: up.id, x: placement.x, y: placement.y, scale: placement.scale, angle: 0 }] }] }],
    }),
  });
  return { draftId: prod.id, mockupUrl: await fetchMockup(fetchImpl, env, prod.id, variant), reused: false };
}

async function sendProofMail(fetchImpl, env, { to, orderName, productTitle, mockupUrl, totalPaid, token, idempotencyKey }) {
  const base = env.PRINTILO_PUBLIC_BASE || "https://printilo-ai.vercel.app";
  const html = proofEmailHtml({
    orderName, productTitle, previewUrl: mockupUrl, totalPaid,
    yesUrl: `${base}/api/proof?a=yes&t=${encodeURIComponent(token)}`,
    noUrl: `${base}/api/proof?a=no&t=${encodeURIComponent(token)}`,
  });
  const headers = { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const r = await fetchImpl("https://api.resend.com/emails", {
    method: "POST", headers,
    body: JSON.stringify({
      from: env.PRINTILO_MAIL_FROM || "Printilo <proofs@shopprintilo.com>",
      to: [to], subject: `Your Printilo design is ready — please confirm (${orderName})`, html,
    }),
  });
  const body = await r.json().catch(() => ({}));
  // Same key already accepted within 24h (payload drifted, e.g. new draft):
  // the customer already has the proof mail — that is success, not failure.
  if (r.status === 409) return { id: null, duplicate: true };
  if (!r.ok) throw new Error("resend/emails " + r.status);
  return body;
}

function requiredEnv(env) {
  return ["SHOPIFY_WEBHOOK_SECRET", "PRINTIFY_API_TOKEN", "RESEND_API_KEY", "PRINTILO_PROOF_SECRET"]
    .filter(k => !env[k]);
}

async function readOrderTags(fetchImpl, env, orderId) {
  const data = await shopifyGraphql(fetchImpl, env,
    `query($id:ID!){order(id:$id){tags}}`, { id: "gid://shopify/Order/" + orderId });
  return (data.order && data.order.tags) || [];
}
async function addOrderTags(fetchImpl, env, orderId, tags) {
  const data = await shopifyGraphql(fetchImpl, env,
    `mutation($id:ID!,$tags:[String!]!){tagsAdd(id:$id,tags:$tags){node{id}userErrors{field message}}}`,
    { id: "gid://shopify/Order/" + orderId, tags });
  const errs = (data.tagsAdd && data.tagsAdd.userErrors) || [];
  if (errs.length) throw new Error("tagsAdd: " + errs[0].message);
}

// orders/paid handler core (fetch injected for tests). Idempotent under
// Shopify retries — see the layer list above dedupeKey().
async function handlePaidOrder(fetchImpl, env, order, meta = {}) {
  const missing = requiredEnv(env);
  if (missing.length) return { status: 503, body: { ok: false, missing } };
  if (order.financial_status !== "paid") return { status: 200, body: { ok: true, skipped: "not paid" } };
  const picked = pickDyoLine(order);
  if (!picked) return { status: 200, body: { ok: true, skipped: "no DYO line" } };
  if (!/^https:\/\//.test(picked.artwork))
    return { status: 422, body: { ok: false, error: "missing _Design artwork property; builder patch required, manual flow" } };
  const key = dedupeKey(order, picked);
  const dup = via => ({ status: 200, body: { ok: true, skipped: "duplicate", via, dedupeKey: key } });
  // Layer 1a: tag already on the payload (no Admin token needed).
  if (orderTags(order).includes(PROOF_SENT_TAG)) return dup("order-tag-payload");
  // Layer 1b: authoritative tag read when the Admin token exists.
  if (env.SHOPIFY_ADMIN_TOKEN) {
    const tags = await readOrderTags(fetchImpl, env, order.id);
    if (tags.includes(PROOF_SENT_TAG)) return dup("order-tag-admin");
  }
  // Layer 2: atomic KV claim before any side effect.
  const claim = await kvClaim(fetchImpl, env, key);
  if (claim === "duplicate") return dup("kv-claim");
  try {
    // Layer 3: reuse the deterministic draft if an earlier delivery made it.
    const existing = await findExistingDraft(fetchImpl, env, key, picked.map[2]);
    const { draftId, mockupUrl, reused } = existing || await createMockup(fetchImpl, env, {
      artwork: picked.artwork, map: picked.map, placement: picked.placement, label: order.name, key });
    // Deterministic expiry (order time + 7d) keeps a retry's mail payload
    // byte-identical for Resend's idempotency check (layer 4).
    const created = Date.parse(order.created_at || "");
    const exp = (Number.isFinite(created) ? Math.floor(created / 1000) : Math.floor(Date.now() / 1000)) + 7 * 24 * 3600;
    const token = sign({
      order: String(order.id), orderName: order.name, draftId,
      variant: picked.map[2], preview: mockupUrl, exp,
    }, env.PRINTILO_PROOF_SECRET);
    const mail = await sendProofMail(fetchImpl, env, {
      to: order.email, orderName: order.name, productTitle: picked.line.title,
      mockupUrl, totalPaid: "£" + order.total_price, token,
      idempotencyKey: `printilo-proof/${order.id}/${key}` });
    // Tag for future deliveries; best-effort — the mail is already sent and
    // layers 2-4 still guard retries if this write fails.
    let tagWarning = null;
    if (env.SHOPIFY_ADMIN_TOKEN) {
      try { await addOrderTags(fetchImpl, env, order.id, [PROOF_SENT_TAG, "printilo-draft-" + draftId]); }
      catch (e) { tagWarning = e.message; console.error("printilo tagsAdd failed", e.message); }
    }
    return { status: 200, body: { ok: true, draftId, mockupUrl, dedupeKey: key,
      draftReused: Boolean(reused), mailDuplicate: Boolean(mail.duplicate),
      webhookId: meta.webhookId || null, ...(tagWarning ? { tagWarning } : {}) } };
  } catch (e) {
    // Release the claim so Shopify's retry can still complete the proof.
    if (claim === "claimed") await kvRelease(fetchImpl, env, key);
    throw e;
  }
}

async function shopifyGraphql(fetchImpl, env, query, variables) {
  const shop = env.SHOPIFY_SHOP_DOMAIN || "si01hj-0k.myshopify.com";
  const body = await api(fetchImpl, `https://${shop}/admin/api/2025-01/graphql.json`, {
    method: "POST",
    headers: { "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (body.errors) throw new Error("shopify graphql error");
  return body.data;
}

// Yes -> Printify production order from the proof draft product.
// No -> Shopify orderCancel with refund. Both need SHOPIFY_ADMIN_TOKEN
// (No) / PRINTIFY_API_TOKEN (Yes); fail-closed otherwise.
async function handleProofAction(fetchImpl, env, { event, order, draftId, variant }) {
  if (event === "proof_confirmed") {
    if (!env.PRINTIFY_API_TOKEN || !env.SHOPIFY_ADMIN_TOKEN) return { status: 503, body: { ok: false, missing: ["PRINTIFY_API_TOKEN/SHOPIFY_ADMIN_TOKEN"] } };
    const data = await shopifyGraphql(fetchImpl, env,
      `query($id:ID!){order(id:$id){name email tags shippingAddress{firstName lastName address1 address2 city province zip countryCode phone}}}`,
      { id: "gid://shopify/Order/" + order });
    if ((data.order.tags || []).includes(IN_PRODUCTION_TAG))
      return { status: 200, body: { ok: true, skipped: "duplicate", via: "order-tag-admin" } };
    const a = data.order.shippingAddress;
    const created = await api(fetchImpl, `${PRINTIFY}/shops/${SHOP_ID}/orders.json`, {
      method: "POST", headers: printifyHeaders(env),
      body: JSON.stringify({
        external_id: "printilo-" + order, label: data.order.name,
        line_items: [{ product_id: draftId, variant_id: variant, quantity: 1 }],
        shipping_method: 1, is_printify_express: false, send_shipping_notification: true,
        address_to: { first_name: a.firstName, last_name: a.lastName, email: data.order.email,
          phone: a.phone || "", country: a.countryCode, region: a.province || "", address1: a.address1,
          address2: a.address2 || "", city: a.city, zip: a.zip },
      }),
    });
    await api(fetchImpl, `${PRINTIFY}/shops/${SHOP_ID}/orders/${created.id}/send_to_production.json`,
      { method: "POST", headers: printifyHeaders(env) });
    try { await addOrderTags(fetchImpl, env, order, [IN_PRODUCTION_TAG]); }
    catch (e) { console.error("printilo tagsAdd failed", e.message); }
    return { status: 200, body: { ok: true, printifyOrder: created.id } };
  }
  if (event === "proof_rejected") {
    if (!env.SHOPIFY_ADMIN_TOKEN) return { status: 503, body: { ok: false, missing: ["SHOPIFY_ADMIN_TOKEN"] } };
    const tags = await readOrderTags(fetchImpl, env, order);
    if (tags.includes(CANCELLED_TAG))
      return { status: 200, body: { ok: true, skipped: "duplicate", via: "order-tag-admin" } };
    const data = await shopifyGraphql(fetchImpl, env,
      `mutation($id:ID!){orderCancel(orderId:$id,refund:true,restock:true,reason:CUSTOMER,notifyCustomer:true){job{id}orderCancelUserErrors{message}}}`,
      { id: "gid://shopify/Order/" + order });
    const errs = data.orderCancel.orderCancelUserErrors || [];
    if (errs.length) throw new Error("orderCancel: " + errs[0].message);
    try { await addOrderTags(fetchImpl, env, order, [CANCELLED_TAG]); }
    catch (e) { console.error("printilo tagsAdd failed", e.message); }
    return { status: 200, body: { ok: true, cancelled: order } };
  }
  return { status: 400, body: { ok: false, error: "unknown event" } };
}

module.exports = { MAPPING, verifyShopifyHmac, pickDyoLine, parsePlacement, createMockup, sendProofMail,
  handlePaidOrder, handleProofAction, requiredEnv, timingEq,
  dedupeKey, orderTags, kvClaim, findExistingDraft, PROOF_SENT_TAG };
