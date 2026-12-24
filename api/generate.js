// Printilo AI design proxy — Gemini Nano Banana (best prompt accuracy in tests 2026-12-24).
// Key lives ONLY in Vercel env (GEMINI_API_KEY, or owner's 2026-12-24 "printilo" sensitive var). Never put it in the Shopify theme.
const MODELS = ["gemini-nano-banana-2.1", "gemini-3.1-flash-image"];
const ALLOWED_ORIGINS = ["https://shopprintilo.com", "https://www.shopprintilo.com"];
const hits = new Map();
function cors(req, res) {
  const origin = req.headers.origin || "";
  if (ALLOWED_ORIGINS.includes(origin) || /\.myshopify\.com$/.test(new URL(origin || "https://x.invalid").hostname)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
}
module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0] || "unknown";
  const now = Date.now(), windowHits = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (windowHits.length >= 20) return res.status(429).json({ error: "Too many designs this hour — please try again later." });
  windowHits.push(now); hits.set(ip, windowHits);
  const key = process.env.GEMINI_API_KEY || process.env.printilo;
  if (!key) return res.status(503).json({ error: "AI studio is being upgraded — please try again shortly." });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const prompt = String((body && body.prompt) || "").trim().slice(0, 500);
  const style = String((body && body.style) || "").trim().slice(0, 80);
  if (prompt.length < 4) return res.status(400).json({ error: "Please describe your design first." });
  const full = "Create print-ready artwork of exactly this: " + prompt +
    ". Follow every detail, colour, count and any exact text in the description precisely — do not add, remove or change anything." +
    (style ? " Art style: " + style + "." : " Clean premium illustration style.") +
    " Single large centred composition filling the frame, bold clean shapes, isolated on a pure solid white background," +
    " die-cut sticker artwork, no watermark, no border, no frame, no extra objects, no extra text beyond what was asked.";
  const upstream = [];
  for (const model of MODELS) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: full }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1" } }
        })
      });
      if (!r.ok) { upstream.push(model + ":" + r.status); continue; }
      const data = await r.json();
      const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
      const img = parts.find(p => p.inlineData && p.inlineData.data);
      if (!img) continue;
      res.setHeader("Content-Type", img.inlineData.mimeType || "image/png");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Printilo-Model", model);
      return res.status(200).send(Buffer.from(img.inlineData.data, "base64"));
    } catch (e) { /* try fallback model */ }
  }
  return res.status(502).json({ error: "The AI studio could not create that design — please try again." });
};
