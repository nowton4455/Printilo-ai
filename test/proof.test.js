"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { sign, verify, proofEmailHtml } = require("../api/proof.js")._test;

test("signed token round-trips and tamper fails", () => {
  const t = sign({ order: "1002", exp: Math.floor(Date.now() / 1000) + 3600 }, "s3cret");
  assert.equal(verify(t, "s3cret").order, "1002");
  assert.equal(verify(t, "wrong"), null);
  assert.equal(verify(t.slice(0, -2) + "xx", "s3cret"), null);
});
test("expired token fails", () => {
  const t = sign({ order: "1002", exp: Math.floor(Date.now() / 1000) - 10 }, "s3cret");
  assert.equal(verify(t, "s3cret"), null);
});
test("proof mail is single product with design and Yes/No, no AI service line", () => {
  const html = proofEmailHtml({
    orderName: "#1002", productTitle: "Design Your Own Mug 11oz",
    previewUrl: "https://images.printify.com/mockup/abc/62327/3387/mug.jpg?camera_label=front", totalPaid: "£23.98",
    yesUrl: "https://printilo-ai.vercel.app/api/proof?a=yes&t=x",
    noUrl: "https://printilo-ai.vercel.app/api/proof?a=no&t=x",
  });
  assert.match(html, /images\.printify\.com\/mockup\//);
  assert.match(html, /Yes, print it/);
  assert.match(html, /No, cancel my order/);
  assert.doesNotMatch(html, /AI Design Service/);
  assert.doesNotMatch(html, /Complete your purchase|Visit our store/);
});

test("proof mail refuses a locally drawn composite picture", () => {
  assert.throws(() => proofEmailHtml({
    orderName: "#1005", productTitle: "Design Your Own Mug 11oz",
    previewUrl: "https://cdn.shopify.com/s/files/composite-mug.png", totalPaid: "£23.98",
    yesUrl: "https://printilo-ai.vercel.app/api/proof?a=yes&t=x",
    noUrl: "https://printilo-ai.vercel.app/api/proof?a=no&t=x",
  }), /Printify-generated mockup/);
});
