# ADR-0003: Fast Scraping, Conditional Jina Fallback & 3-Tier Timeout-Guarded AI Cascade

- **Status**: Accepted
- **Date**: 2027-01-01
- **Related Spec**: `docs/specs/fast-vercel-recipe-api.md`

## Context
The legacy Python GitHub Actions pipeline (`scripts/generate_recipe.py`) takes **3–6 minutes** per recipe because it runs on a cold Actions runner, invokes `r.jina.ai` aggressively, sends up to 35,000 characters of blog prose to outdated Gemini 3.x model IDs (`gemini-3.8-flash`, etc.) with 4.5s–12.5s artificial throttles, and sequentially probes up to 25 image candidates with 10s timeouts each. Additionally, Cloudflare-protected blogs fail without offering a text-paste fallback.

To hit **4–8 seconds (p50)** inside a `60s` Vercel Serverless Function (`maxDuration: 60`), every network and LLM stage needs bounded concurrency, strict timeouts, compact prompts, and explicit fallback tiers.

## Decision
1. **Shared URL Normalization & Duplicate-Paste Recovery (`src/utils/urlCleaner.ts`)**:
   - Strip tracking parameters (`fbclid`, `gclid`, `igsh`, `igshid`, `si`, `ref`, `mc_cid`, `mc_eid`, and `utm_*` case-insensitively) while preserving meaningful query parameters.
   - Detect concatenated URLs (multiple `http(s)://` substrings): collapse identical duplicates to a single URL; reject distinct concatenated URLs or malformed/non-HTTP(S) strings with `INVALID_URL`.
2. **Fast HTML/JSON-LD Scraper with Conditional `r.jina.ai` (`src/server/scraper.ts`)**:
   - Direct fetch (`8s` timeout, `2 MB` cap) via `safeFetch` using browser headers (or `facebookexternalhit/1.1` for `facebook.com` / `fb.com` / `fb.watch`).
   - Parse with `cheerio`: extract Schema.org `Recipe` and `VideoObject` from `application/ld+json` (resolving `@graph` / `@id`), OpenGraph/meta tags, cleaned article text (stripping nav/footer/aside/ads/comments/related widgets), ranked image candidates, and normalized trusted video embeds (YouTube/Shorts -> `youtube-nocookie.com/embed/...`, Instagram -> `/embed`, TikTok -> `/embed/v2/...`, MP4).
   - **Skip `r.jina.ai`** whenever valid Schema.org `Recipe` JSON-LD is extracted (`scrapeStrategy: "direct_jsonld"`) OR non-challenge article text has `>= 400` chars with `>= 1` valid image candidate (`scrapeStrategy: "direct_html"`).
   - Invoke `r.jina.ai` (`10s` timeout, `2 MB` cap, `User-Agent: ulubione-przepisy-kasi/1.0`, optional `Authorization: Bearer ${JINA_API_KEY}`) only when direct fetch fails, hits an anti-bot challenge, or yields insufficient content.
   - If direct fetch + conditional `r.jina.ai` still produce challenge markers (e.g., Cloudflare *"Just a moment..."*, *"verify you are human"*) or `< 120` usable characters, return HTTP `422` `{ code: "SCRAPE_BLOCKED", message, sourceUrl }` and invoke **zero** AI providers.
   - **Compact Prompting**: When valid JSON-LD `Recipe` data exists, send pruned JSON-LD (`<= 12,000` chars) + candidate media URLs instead of full blog HTML/prose.
3. **3-Tier Timeout-Guarded AI Cascade via Direct `fetch` (`src/server/aiCascade.ts`)**:
   - Use lightweight standard `fetch` calls (zero heavy vendor SDKs, keeping serverless bundle lean and fast to cold-start):
     - **Tier 1 (Primary)**: Vercel AI Gateway (`https://ai-gateway.vercel.sh/v1/chat/completions`), auth `AI_GATEWAY_API_KEY || VERCEL_OIDC_TOKEN`, optional `AI_GATEWAY_ENABLED=false` kill-switch (0ms bypass), default model `google/gemini-2.5-flash` (overrideable via `AI_GATEWAY_MODEL`, verified live against `/v1/models`), `reasoning: { effort: "none" }` (only for `google/gemini-2.5*` models whose `reasoning_options` advertise `"none"`), `response_format: { type: "json_object" }`, `15s` timeout. **Credit-Exhaustion Fail-Fast**: HTTP `402` (Spend Quota / \$5 credit depleted), `403`, `429`, `5xx`, or timeout triggers immediate single-pass failover (~150ms, zero retry/sleep) to Tier 2 so exhausting the \$5 credit still yields ~5–9s serverless generation at \$0.
     - **Tier 2 (Fallback 1 — Free)**: OpenRouter (`https://openrouter.ai/api/v1/chat/completions`), auth `OPENROUTER_API_KEY`, configurable `:free` model cascade via `OPENROUTER_MODELS` (defaulting to `google/gemma-4-26b-a4b-it:free,google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free,openrouter/free`), up to 2 attempts, `15s` timeout per attempt.
     - **Tier 3/4 (Fallback 2 & 3 — Free)**: Groq Cloud (`GROQ_API_KEY`, `https://api.groq.com/openai/v1/chat/completions`, default `GROQ_MODEL || "llama-3.3-70b-versatile"`, `12s` timeout, compact `<= 8,000`-char prompt) followed by Direct Google Gemini Developer API (`GEMINI_API_KEY` sent via `x-goog-api-key` header — never query string, `gemini-2.5-flash`, `thinkingConfig: { thinkingBudget: 0 }`, `15s` timeout).
   - Enforce a shared **50s AI/pipeline wall-clock deadline** (leaving a 10s safety margin inside Vercel's `maxDuration: 60s`), reserving `>= 8s` for image verification and GitHub atomic commit. Do not launch a fallback attempt when `< 3s` remains in the AI budget.
   - If zero AI provider keys are configured, fail fast with HTTP `503` `{ code: "AI_NOT_CONFIGURED", message }` before scraping.
   - If all configured providers fail, return HTTP `502` `{ code: "AI_PROVIDER_FAILED", message }`.
4. **Parallel Image Verification, Ephemeral Persistence & Fallback Search (`src/server/images.ts`)**:
   - Probe at most **6** top candidates in parallel (`Promise.allSettled`, `4s` timeout per probe, `Range: bytes=0-65535`) reading PNG/GIF/WebP/JPEG dimensions from header magic bytes (zero native dependencies like `sharp`). Reject `< 200×200` px, `< 5000` bytes, `.svg`, `.ico`, non-image MIME types, and `404`/`410`. Keep `inconclusive` (e.g., hotlink-protected `403`) only when zero `verified` candidates succeed.
   - Download ephemeral/signed CDN images (`fbcdn.net`, `cdninstagram.com`, `tiktokcdn*.com`, or `oe=` / `x-expires=` params) up to `5 MB`, verify magic bytes, and return binary blobs for atomic commit under `public/images/recipes/<slug>-main.<ext>` (and `-step-<n>.<ext>`).
   - When zero source images exist (text-only post or Paste Recipe Text mode), query Wikipedia PageImages (`pl`/`en`), Wikimedia Commons, and Openverse **in parallel** (`5s` total budget) using LLM-generated `imageSearchQueries`, falling back safely to `/favicon.svg`.
5. **Strict Polish Normalization & Hallucination Guard (`src/server/normalizer.ts`)**:
   - Reuse the proven Polish culinary prompt rules (metric conversions, decimal amounts, zero blog fluff, 6 categories, 3 difficulties).
   - Strip any hallucinated `images[].url` / `videos[].url` not present in the server-collected candidate allowlist, ensure exactly one `isMain: true` at index `0`, populate default `sourceUrl` (`https://ulubione-przepisy-kasi.vercel.app/przepis/<slug>`) and `sourceDomain: "własny przepis"` in text mode when omitted, and validate the final payload with `serverRecipeSchema.safeParse()`.

## Alternatives Considered
1. **Install Vercel AI SDK (`ai` + `@ai-sdk/gateway`) and official OpenAI/Gemini SDKs**:
   - *Pros*: Typed abstractions and streaming helpers.
   - *Cons*: Adds substantial dependency weight and cold-start overhead for a single non-streaming JSON-object call across OpenAI-compatible HTTP endpoints. Direct `fetch` with explicit `AbortSignal.timeout` keeps the bundle tiny, transparent, and easy to mock deterministically in Vitest.
2. **Headless browser scraping (Playwright/Puppeteer) for Cloudflare sites**:
   - *Pros*: Bypasses simple JS challenges.
   - *Cons*: Hundreds of MB bundle overhead, 10–30s cold start, fragile on Vercel Hobby, and violates anti-bot boundaries. Replaced by explicit `SCRAPE_BLOCKED` detection + Paste Recipe Text mode.
3. **Sequential image probing across 25 candidates**:
   - *Pros*: Marginally broader candidate sweep.
   - *Cons*: Worst-case 250s stall. Parallel probing of the top 6 ranked candidates finishes in `<= 4s`.

## Consequences
- **Positive**: Typical JSON-LD recipe generation drops from 3–6 minutes to ~4–8 seconds; Paste Recipe Text runs in ~3–5 seconds; AI Gateway `google/gemini-2.5-flash` with `reasoning: { effort: "none" }` minimizes both latency and token spend; multi-tier fallback absorbs transient `429`/`5xx`/timeouts cleanly; `r.jina.ai` quotas are preserved.
- **Trade-offs & Risks**: Free-tier OpenRouter models and fallback image APIs vary in output formatting and uptime; mitigated by JSON-fence stripping, defensive normalization, candidate-allowlist filtering, and `/favicon.svg` fallback. Sending `reasoning: { effort: "none" }` is scoped to `google/gemini-2.5*` models verified on `/v1/models`.
- **Compliance / Guardrails**: Unit tests verify `r.jina.ai` is skipped on valid JSON-LD/rich HTML, zero AI calls occur on `SCRAPE_BLOCKED`, AI cascade falls back across Tiers 1–3 under timeout/429/500 errors, hallucinated image/video URLs are stripped, and parallel image verification enforces the 6-candidate / 4s cap.
