"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { verifyProxySignature } = require("../lib/session.js");

// Shopify docs worked example: secret "hush".
const DOCS_QS = "extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1" +
  "&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555" +
  "&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb";

test("proxy signature: Shopify docs example verifies", () => {
  assert.equal(verifyProxySignature(DOCS_QS, "hush", 1317327555), true);
});
test("proxy signature: wrong secret / tampered param / stale timestamp fail", () => {
  assert.equal(verifyProxySignature(DOCS_QS, "wrong", 1317327555), false);
  assert.equal(verifyProxySignature(DOCS_QS.replace("extra=1", "extra=9"), "hush", 1317327555), false);
  assert.equal(verifyProxySignature(DOCS_QS, "hush", 1317327555 + 3600), false);
});
test("proxy signature: repeated shop param rejected, missing secret fails closed", () => {
  assert.equal(verifyProxySignature(DOCS_QS + "&shop=evil.myshopify.com", "hush", 1317327555), false);
  assert.equal(verifyProxySignature(DOCS_QS, "", 1317327555), false);
  assert.equal(verifyProxySignature("", "hush", 1317327555), false);
});
