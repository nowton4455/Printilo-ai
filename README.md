# Printilo AI

Secure server-side proxy for Printilo's AI design generator (shopprintilo.com).
The storefront calls `POST /api/generate` with `{prompt, style}`; the proxy
builds an exact-detail prompt and generates with Gemini image models
(Nano Banana 2.1 first, 3.1 Flash Image fallback), origin-locked to
shopprintilo.com with a per-IP rate limit.

## Setup (Vercel)

1. Import this repo into Vercel as project `printilo-ai`.
2. Settings → Environment Variables → add `GEMINI_API_KEY`
   (key from https://aistudio.google.com/apikey) for Production.
3. Redeploy.

Never commit the key. It lives only in Vercel environment variables.
