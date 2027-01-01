# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2027-01-01

### Added
- **Fast Vercel Serverless Recipe API (`POST /api/add-recipe`)**: Added a Node.js Fluid Compute endpoint (`maxDuration: 60` via `vercel.json`) reducing end-to-end recipe generation latency from 3–6 minutes to ~4–8s p50 (URL mode) and ~3–5s p50 (paste-text mode), while preserving dual-target Astro static builds for Vercel and GitHub Pages.
- **Fast Direct HTML / JSON-LD Scraper**: Added `cheerio`-based HTML/JSON-LD extraction (`src/server/scraper.ts`) that skips `r.jina.ai` whenever valid `Recipe` JSON-LD or rich HTML (>= 400 chars + >= 1 image) is available, and fails fast with `422 SCRAPE_BLOCKED` (zero AI calls) on Cloudflare/bot-challenged pages.
- **4-Step Timeout-Guarded AI Cascade**: Added `src/server/aiCascade.ts` routing through `Vercel AI Gateway` (`google/gemini-2.5-flash`) -> `OpenRouter :free` -> `Groq` -> `Direct Gemini`, with zero-retry instant failover on `402`/`403` credit exhaustion and an `AI_GATEWAY_ENABLED=false` 0ms bypass kill-switch.
- **Parallel Image Pipeline & Atomic GitHub Committer**: Added parallel magic-byte image probing (max 6 candidates, 4s timeout), ephemeral CDN downloading (`<= 5 MB`) committed atomically alongside recipe JSON via the GitHub Git Data API, immediate `previewRecipe` raw GitHub URL rewriting, and parallel Wikimedia/Wikipedia/Openverse fallback search (`-> /favicon.svg`).
- **Paste Recipe Text Mode & Blocked-Scrape Recovery**: Added accessible `Z linku` / `Wklej tekst przepisu` tabs (`30..30,000` chars) to `AddRecipeModal.tsx`, one-click `SCRAPE_BLOCKED` recovery pre-filling the source URL and focusing the textarea, instant preview via `saveInstantRecipe` (zero GitHub Actions polling), and an optional engine mode switch in Modal Settings (`kasia_recipe_engine_mode`) plus an outage fallback CTA to GitHub Actions.
- **Shared URL Cleaner**: Added pure `src/utils/urlCleaner.ts` to strip tracking parameters (`fbclid`, `utm_*`, `igsh`, `igshid`, `gclid`, `si`, `ref`, `mc_cid`, `mc_eid`), collapse identical duplicated pasted URLs, and reject distinct multi-URL inputs.
- **Architecture, Spec & Operations Docs**: Added `docs/specs/fast-vercel-recipe-api.md`, ADRs `docs/adr/0001`–`0003`, and operational runbook `docs/runbooks/fast-vercel-recipe-api.md`.

### Changed
- **Hardened GitHub Actions Fallback**: Updated `.github/workflows/add-recipe.yml` with `timeout-minutes: 5`, valid `gemini-2.5-flash,gemini-2.5-flash-lite` model defaults, and safe `env:` + `printf` step summary output.
- **Bounded Python Fallback Timeouts**: Updated `scripts/generate_recipe.py` with `25s` provider request timeouts, valid `gemini-2.5-flash` defaults, and expanded Python unit test coverage.
- **Project Documentation**: Updated `docs/ARCHITECTURE.md`, `docs/AI_AGENT.md`, and `README.md` to document the Vercel Serverless primary flow, Paste Recipe Text mode, and Vercel environment variables.

### Security
- **Fail-Fast Authorization**: Enforced `Authorization: Bearer` validation (`401 UNAUTHORIZED` / `403 FORBIDDEN`) in `api/add-recipe.ts` before body parsing, scraping, AI calls, or GitHub writes, using SHA-256 `timingSafeEqual` for `RECIPE_API_KEY` and GitHub `ALLOWED_GITHUB_USERS` / repository `push` permission verification.
- **DNS-Resolved SSRF & Redirect Hardening**: Blocked private, loopback, link-local, metadata, IPv4-mapped IPv6, NAT64 (`64:ff9b::`), and Teredo (`2001::/32`) targets across initial requests and manual redirect hops; stripped credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `x-api-key`, `x-goog-api-key`) on cross-origin redirects, stripped `Referer` on `https -> http` downgrades, and converted `POST -> GET` on `301`/`302`/`303` redirects.
- **Strict CORS & Response Headers**: Restricted CORS to exact allowlisted origins (`phxphoenix.github.io`, `ulubione-przepisy-kasi.vercel.app`, `ALLOWED_ORIGINS`), gated localhost dev origins off when `VERCEL_ENV === 'production'`, and enforced `Vary: Origin` and `Cache-Control: no-store`.
- **AI Prompt & Log Redaction Guardrails**: Added iterative `</UNTRUSTED_RECIPE_SOURCE>` closing-tag stripping, `512 KB` streaming AI response body cap, strict Zod schema + scraped media URL allowlist enforcement, host-anchored Instagram/TikTok URL parsing, and structured JSON log redaction covering tokens, API keys, JWTs, `jina_` keys, and pasted recipe text.
