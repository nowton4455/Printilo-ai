// Shopify orders/paid webhook -> Printify mockup -> Resend proof mail.
"use strict";
const { verifyShopifyHmac, handlePaidOrder } = require("../lib/automation.js");
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (!verifyShopifyHmac(raw, req.headers["x-shopify-hmac-sha256"], process.env.SHOPIFY_WEBHOOK_SECRET))
    return res.status(401).json({ ok: false, error: "bad hmac" });
  let order; try { order = JSON.parse(raw.toString("utf8")); }
  catch { return res.status(400).json({ ok: false }); }
  try {
    const r = await handlePaidOrder(fetch, process.env, order,
      { webhookId: req.headers["x-shopify-webhook-id"] || null });
    return res.status(r.status).json(r.body);
  } catch (e) {
    console.error("shopify-order", e.message);
    // Paid order without a proof mail must never fail silently.
    require("./generate.js").alert("shopify_order_automation_failed",
      { dedupe: String(order.name || order.id), order: order.name || null }).catch(() => {});
    return res.status(502).json({ ok: false, error: "automation failed; manual flow" });
  }
};
module.exports.config = { api: { bodyParser: false } };
