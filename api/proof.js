// Printilo proof confirmation — owner flow LOCKED 2026-12-26:
// customer pays on Shopify FIRST -> customer's design is built on the
// EXACT ordered product in Printify (per-order unpublished draft product,
// exact blueprint/provider/variant, builder placement) -> Printify itself
// generates the mockup picture (images.printify.com/mockup/...) -> ONE
// proof mail carrying THAT Printify mockup picture + Yes/No buttons.
// Locally drawn composites are BANNED as the customer picture: the mail
// image must be the Printify-made mockup of the specific product, so what
// the customer confirms is exactly what will print. ->
// Yes: order proceeds to production. No: Shopify order cancelled/refunded
// by the automation listening on PRINTILO_PROOF_WEBHOOK_URL.
// GET never changes state (mail scanners prefetch links); the customer
// confirms with a POST button on the landing page. Tokens are HMAC-signed
// with PRINTILO_PROOF_SECRET (server env only, never in theme/mail source
// beyond the signed link itself). Fail-closed when secret/webhook absent.
"use strict";
const crypto = require("crypto");

function b64url(buf) { return Buffer.from(buf).toString("base64url"); }
function sign(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return body + "." + sig;
}
function verify(token, secret) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  let given; try { given = Buffer.from(sig, "base64url"); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload; try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  if (!payload || typeof payload.order !== "string" || !payload.order) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}
function esc(s) {
  return String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// Single-product proof mail: ONE item (the designed product), placed-design
// image, total paid, Yes/No buttons. No separate AI-service line ever.
function isPrintifyMockup(url) {
  return typeof url === "string" && /^https:\/\/images\.printify\.com\/mockup\//.test(url);
}
function proofEmailHtml({ orderName, productTitle, previewUrl, totalPaid, yesUrl, noUrl }) {
  if (!isPrintifyMockup(previewUrl)) {
    throw new Error("proof mail picture must be the Printify-generated mockup (images.printify.com/mockup/...), not a local composite");
  }
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#123528;max-width:560px;margin:0 auto;padding:24px">
<h1 style="margin:0 0 8px">Printilo</h1>
<p>Your design is ready — this is exactly how your product will look:</p>
<img src="${esc(previewUrl)}" alt="Your design on your ${esc(productTitle)}" width="420" style="display:block;width:100%;max-width:420px;border-radius:16px;border:1px solid #e5ddc8">
<p style="font-size:18px"><strong>${esc(productTitle)}</strong> · Order ${esc(orderName)} · Paid ${esc(totalPaid)}</p>
<p>Shall we print it exactly like this?</p>
<p>
<a href="${esc(yesUrl)}" style="display:inline-block;background:#123528;color:#fff;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold">Yes, print it</a>
&nbsp;
<a href="${esc(noUrl)}" style="display:inline-block;background:#fff;color:#b00020;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold;border:2px solid #b00020">No, cancel my order</a>
</p>
<p style="color:#666;font-size:13px">If you cancel, we refund your payment in full. Nothing is printed until you confirm.</p>
</body></html>`;
}
function landingHtml(payload, action) {
  const yes = action === "yes";
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#123528;max-width:520px;margin:40px auto;padding:24px;text-align:center">
<h1>Printilo</h1>
${payload.preview ? `<img src="${esc(payload.preview)}" alt="Your design" width="360" style="max-width:100%;border-radius:16px;border:1px solid #e5ddc8">` : ""}
<p style="font-size:18px">${yes ? "Confirm we should print your design exactly like this?" : "Cancel this order and refund your payment in full?"}</p>
<form method="POST"><button type="submit" style="background:${yes ? "#123528" : "#b00020"};color:#fff;border:0;padding:16px 36px;border-radius:999px;font-size:17px;font-weight:bold;cursor:pointer">${yes ? "Yes, print it" : "No, cancel my order"}</button></form>
</body></html>`;
}

async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const secret = process.env.PRINTILO_PROOF_SECRET || "";
  if (!secret) return res.status(503).send("Proof confirmation is being set up.");
  const url = new URL(req.url, "https://printilo-ai.vercel.app");
  const token = url.searchParams.get("t") || "";
  const action = url.searchParams.get("a") === "no" ? "no" : "yes";
  const payload = verify(token, secret);
  if (!payload) return res.status(400).send("This link has expired — please reply to your order email and we will help.");
  if (req.method === "GET") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(landingHtml(payload, action));
  }
  if (req.method !== "POST") return res.status(405).send("Method not allowed");
  const webhook = process.env.PRINTILO_PROOF_WEBHOOK_URL || "";
  if (!/^https:\/\//.test(webhook)) return res.status(503).send("Proof confirmation is being set up.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(process.env.PRINTILO_INTERNAL_SECRET ? { "X-Printilo-Internal": process.env.PRINTILO_INTERNAL_SECRET } : {}) }, body: JSON.stringify({ event: action === "yes" ? "proof_confirmed" : "proof_rejected", order: payload.order, draftId: payload.draftId || null, variant: payload.variant || null, ts: new Date().toISOString() }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("webhook " + r.status);
  } catch {
    return res.status(502).send("Something went wrong — please reply to your order email and we will sort it.");
  } finally { clearTimeout(timer); }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(`<!doctype html><html><body style="font-family:Arial,sans-serif;color:#123528;max-width:520px;margin:60px auto;padding:24px;text-align:center"><h1>Printilo</h1><p style="font-size:19px">${action === "yes" ? "Thank you — your product is going to print. We will email you when it ships." : "Cancelled — your refund is on its way. Nothing will be printed."}</p></body></html>`);
}
module.exports = handler;
module.exports._test = { sign, verify, proofEmailHtml, landingHtml, esc, isPrintifyMockup };
