// Session-proof minting (design, code-ready 2026-12-26; NOT yet wired).
// Problem: /api/generate can require X-Printilo-Session (HMAC token), but
// the theme can never hold PRINTILO_SESSION_SECRET, and an open minting
// endpoint would let anyone mint — worthless. The only sound minter is a
// Shopify app proxy: the storefront calls shopprintilo.com/apps/printilo/
// session, Shopify forwards it here with shop/path_prefix/timestamp/
// logged_in_customer_id + a hex HMAC-SHA256 `signature` keyed by the app's
// client secret. We verify that signature, then mint a short-lived token
// (generate.js mintSessionToken format) for the builder to send as
// X-Printilo-Session. Fail-closed: no SHOPIFY_APP_PROXY_SECRET or no
// PRINTILO_SESSION_SECRET in env = 503, nothing minted. Wiring steps are in
// the run report (custom app + proxy route + theme fetch + flag flip last).
"use strict";
const crypto = require("crypto");

// Shopify app-proxy signature: drop `signature`, collapse repeated keys
// comma-joined, sort "key=value" pairs, concatenate with NO separator,
// hex HMAC-SHA256 with the app client secret. Repeated shop/signature/
// timestamp params are rejected outright (collapsing them would sign a
// value no single parameter holds). Timestamp must be within 90s
// (Shopify's own library rule) to stop replay of a captured URL.
function verifyProxySignature(rawQuery, secret, nowSec) {
  if (!secret || typeof rawQuery !== "string" || !rawQuery) return false;
  const params = new Map();
  for (const [k, v] of new URLSearchParams(rawQuery)) {
    if (!params.has(k)) params.set(k, []);
    params.get(k).push(v);
  }
  for (const k of ["shop", "signature", "timestamp"])
    if (!params.has(k) || params.get(k).length !== 1) return false;
  const ts = parseInt(params.get("timestamp")[0], 10);
  const now = nowSec || Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 90) return false;
  const given = params.get("signature")[0];
  params.delete("signature");
  const message = [...params].map(([k, vs]) => k + "=" + vs.join(",")).sort().join("");
  const expected = crypto.createHmac("sha256", secret).update(message).digest("hex");
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { verifyProxySignature };
