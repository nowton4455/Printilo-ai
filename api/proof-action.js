// Internal Yes/No action receiver (proof.js POSTs here with shared secret).
// Yes -> Printify production. No -> Shopify cancel + refund.
"use strict";
const { handleProofAction, timingEq } = require("../lib/automation.js");
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  if (!timingEq(req.headers["x-printilo-internal"], process.env.PRINTILO_INTERNAL_SECRET))
    return res.status(401).json({ ok: false });
  try {
    const r = await handleProofAction(fetch, process.env, req.body || {});
    return res.status(r.status).json(r.body);
  } catch (e) {
    console.error("proof-action", e.message);
    require("./generate.js").alert("proof_action_failed",
      { dedupe: String((req.body || {}).order || ""), event: (req.body || {}).event || null }).catch(() => {});
    return res.status(502).json({ ok: false, error: "action failed; manual flow" });
  }
};
