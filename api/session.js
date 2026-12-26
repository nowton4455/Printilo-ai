// App-proxy session minter — see lib/session.js for the design.
// GET via Shopify app proxy only; direct calls without a valid Shopify
// signature get 401, unconfigured env gets 503. Mints a 10-minute
// X-Printilo-Session token for /api/generate. No secret ever ships to
// the theme; the token is short-lived and single-purpose.
"use strict";
const { verifyProxySignature } = require("../lib/session.js");
const { mintSessionToken } = require("./generate.js")._test;

module.exports = function session(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "GET only", code: "method_not_allowed" });
  }
  const proxySecret = process.env.SHOPIFY_APP_PROXY_SECRET || "";
  const sessionSecret = process.env.PRINTILO_SESSION_SECRET || "";
  if (!proxySecret || !sessionSecret)
    return res.status(503).json({ error: "session proof not configured", code: "session_not_configured" });
  const rawQuery = String(req.url || "").split("?")[1] || "";
  const shop = new URLSearchParams(rawQuery).get("shop") || "";
  const allowedShop = process.env.SHOPIFY_SHOP_DOMAIN || "si01hj-0k.myshopify.com";
  if (shop !== allowedShop || !verifyProxySignature(rawQuery, proxySecret))
    return res.status(401).json({ error: "bad proxy signature", code: "session_invalid" });
  return res.status(200).json({ token: mintSessionToken(sessionSecret, 600), expiresIn: 600 });
};
