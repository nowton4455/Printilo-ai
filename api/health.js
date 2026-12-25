// Printilo AI health/config status — GET only, no secrets, no counts.
// Makes degraded modes loud instead of silent: if the durable limiter is
// not_configured, shared limiting is NOT active (per-instance caps only)
// until Upstash/Vercel-KV env vars are provisioned. See README.
"use strict";
const generate = require("./generate.js");

module.exports = function health(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "GET only", code: "method_not_allowed" });
  }
  return res.status(200).json(generate._test.configStatus());
};
