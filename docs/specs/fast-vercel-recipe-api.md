# Specification: Fast Vercel Serverless Recipe Generation API with AI Gateway and Text Paste Fallback

- **Slug**: `fast-vercel-recipe-api`
- **Track**: `feature`
- **Context**: `brownfield`
- **Status**: `Draft`
- **Date**: `2027-01-01`
- **UI Surface Assessment**: `Visual UI In Scope: false`

---

## 1. Problem Statement & Goal

### Problem Statement
Adding a recipe to **Ulubione przepisy Kasi** currently dispatches the `.github/workflows/add-recipe.yml` GitHub Actions workflow, which provisions an `ubuntu-latest` runner, installs Python dependencies, scrapes the source page (often calling `r.jina.ai` and probing up to 25 image candidates sequentially with 10s timeouts), calls an outdated Gemini 3.x model cascade (`gemini-3.8-flash`, etc.) with throttling guards, commits to `main`, and forces the frontend (`RecipeGenerationTracker.tsx`) to poll GitHub Actions every 4 seconds before fetching the JSON via GitHub Contents API.

This architecture causes three severe user-facing pain points:
1. **Extreme latency (3–6 minutes per recipe)** due to GitHub Actions cold queue, runner setup, sequential image probes, and polling delays.
2. **Frequent failures & hangs** on Cloudflare-protected culinary blogs (e.g., `simplehomeedit.com` returning HTTP 403 challenge), private social media posts, or hanging/invalid Gemini 3.x model calls with no job-level timeout.
3. **No fallback when automated scraping is blocked**: when a site blocks server-side fetching, the user has no way to paste copied recipe text and still generate a clean structured Polish recipe.

### Goal
Move the primary recipe generation pipeline to a **Vercel Serverless API Route (`POST /api/add-recipe`)** inside the existing Astro 5 repository while preserving full static prerendering for the catalog and recipe detail pages (and full GitHub Pages static build compatibility):
- Reduce end-to-end recipe addition time from **3–6 minutes to ~4–8 seconds** (p50) for standard culinary pages with Schema.org JSON-LD or rich HTML.
- Eliminate scraping/AI hangs through **strict per-stage timeouts**, a **3-tier AI cascade** led by **Vercel AI Gateway (`google/gemini-2.5-flash`)**, conditional `r.jina.ai` usage, and **parallel top-candidate image verification**.
- Persist the generated recipe JSON (and any ephemeral CDN images) directly to GitHub (`main`) in a single atomic commit and return the validated `Recipe` immediately so `AddRecipeModal.tsx` displays it via `saveInstantRecipe(recipe)` with zero polling.
- Provide a seamless **Paste Recipe Text (`Wklej tekst przepisu`)** mode both on demand and automatically offered whenever a URL is blocked by Cloudflare/anti-bot protections (`code: "SCRAPE_BLOCKED"`).

---

## 2. Scope Boundaries

### In Scope
1. **Hybrid Astro 5 + Vercel Serverless Endpoint (`POST /api/add-recipe`)**:
   - Configure Vercel serverless deployment support while keeping all user-facing pages (`src/pages/index.astro`, `src/pages/przepis/[slug].astro`) statically prerendered and ensuring `GITHUB_ACTIONS=true npm run build` produces a pure static `dist/` for GitHub Pages with zero adapter errors.
   - Configure Vercel function timeout (`maxDuration = 60` seconds) to prevent premature 10s serverless cutoffs during worst-case fallback cascades.
2. **URL Normalization & Sanitization**:
   - Strip tracking query parameters (`fbclid`, `utm_*`, `igsh`, `igshid`, `si`, `ref`, `mc_cid`, `mc_eid`, `gclid`).
   - Detect and recover accidentally concatenated duplicate URLs (e.g., `https://example.com/ahttps://example.com/a` -> `https://example.com/a`) and reject ambiguous multi-URL or malformed inputs with `INVALID_URL`.
3. **Fast, Resilient Scraping Pipeline (TypeScript/Node.js)**:
   - Direct HTML fetch with realistic browser headers (and `facebookexternalhit/1.1` for `facebook.com`, `fb.com`, `fb.watch`) with strict 8s timeout and 2 MB body cap.
   - Parse Schema.org `Recipe` & `VideoObject` JSON-LD (resolving `@graph` / `@id`), OpenGraph/meta tags, article body text, image candidates, and normalized video embeds (YouTube/Shorts, Instagram, TikTok, MP4).
   - **Skip `r.jina.ai` completely** when direct HTML already yields a valid Schema.org `Recipe` JSON-LD OR rich article text (`>= 400` chars) with at least 1 valid image candidate. Call `r.jina.ai` (with optional `JINA_API_KEY` header, 10s timeout) only when direct fetch fails, returns anti-bot challenge, or yields insufficient content.
   - Detect anti-bot/Cloudflare challenges and empty/private pages and return structured HTTP `422` `{ code: "SCRAPE_BLOCKED", message, sourceUrl }`.
   - When valid Schema.org `Recipe` JSON-LD is present, send compact JSON-LD + media candidates to the LLM instead of 35,000 chars of raw blog prose.
4. **4-Step Timeout-Guarded AI Cascade (Zero-Penalty Credit Exhaustion Failover)**:
   - **Tier 1 (Primary)**: Vercel AI Gateway (`https://ai-gateway.vercel.sh/v1`, env `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN`, optional kill-switch `AI_GATEWAY_ENABLED=false` for 0ms bypass, default model `google/gemini-2.5-flash` configurable via `AI_GATEWAY_MODEL`, thinking disabled/minimal for speed, hard timeout `15s`). On HTTP `402` (Spend Quota / \$5 credit exhausted), `403`, `429`, `5xx`, or timeout, **immediately fails over with zero retry/sleep (~150ms)** to Tier 2.
   - **Tier 2 (Fallback 1 — Free)**: OpenRouter (`https://openrouter.ai/api/v1`, env `OPENROUTER_API_KEY`, fast configurable `:free` model cascade via `OPENROUTER_MODELS`, hard timeout `15s` per attempt).
   - **Tier 3 (Fallback 2 — Free)**: Groq Cloud (`GROQ_API_KEY`, fast active text model, `12s` timeout) -> **Tier 4 (Fallback 3 — Free)**: Direct Google Gemini Developer API (`GEMINI_API_KEY`, `gemini-2.5-flash` with `thinkingBudget: 0`, `15s` timeout) if configured.
   - Because Vercel Serverless Function hosting (Hobby free tier) is independent of Vercel AI Gateway's \$5/mo credit, exhausting the \$5 credit still completes recipes in **~5–9 seconds at \$0** inside `/api/add-recipe` via OpenRouter/Groq/Direct Gemini!
   - Enforce Polish culinary editorial rules (Polish language, metric unit conversions, zero blog fluff, valid 6 categories & 3 difficulties, numeric amounts for portion scaling, Zod validation against `recipeSchema`).
5. **Parallel Image Verification, Ephemeral CDN Persistence & Fallback Search**:
   - Verify only the chosen/top image candidates (up to 6 candidates) in parallel (`Promise.allSettled`, `4s` timeout per probe, reading magic bytes/dimensions & rejecting `< 200x200` px or `< 5000` bytes, `.svg`, `.ico`, avatars, UI icons).
   - Detect ephemeral/signed CDN images (`fbcdn.net`, `cdninstagram.com`, `tiktokcdn*.com`, or `oe=` / `x-expires=` query params), download up to 5 MB, and persist to `public/images/recipes/<slug>-main.<ext>` (and `-step-<n>.<ext>` if applicable).
   - When no source images exist (e.g., text-only post or Paste Recipe Text mode), run parallel fallback search against Wikimedia Commons / Wikipedia PageImages / Openverse using LLM-generated `imageSearchQueries` (`5s` budget), with safe fallback to `/favicon.svg` if all external searches return empty.
6. **Atomic GitHub Persistence & Immediate Instant Preview Response**:
   - Generate a unique `slug` checked against existing files in `src/content/recipes/` on `main` (avoiding slug collisions via `-2`, `-3`, ...).
   - Commit `src/content/recipes/<slug>.json` (and any persisted `public/images/recipes/<slug>-*` binary blobs) to `main` via GitHub REST API — using the Git Data API (blobs -> tree -> commit -> ref update) for a **single atomic commit** whenever images + JSON are written together (or Contents API for JSON-only).
   - Return `{ recipe, previewRecipe, commitSha, provider, durationMs }` immediately in the HTTP `201` response. For persisted local images not yet deployed to Vercel CDN, `previewRecipe` maps local `/images/recipes/...` paths to `https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/<commitSha>/public/images/recipes/...` so Instant Preview renders the real photo immediately.
7. **Frontend Integration (`AddRecipeModal.tsx`, `RecipeWorkflowController.tsx`, new API client helper)**:
   - Call `POST /api/add-recipe` (same-origin on Vercel; cross-origin `https://ulubione-przepisy-kasi.vercel.app/api/add-recipe` from GitHub Pages via explicit CORS allowlist).
   - Support two input modes inside the existing `AddRecipeModal.tsx` form view: **Z linku** (URL) and **Wklej tekst przepisu** (textarea + optional source URL).
   - On `SCRAPE_BLOCKED` error, display a clear Polish message with a one-click button to switch to **Wklej tekst przepisu** pre-filling the optional source URL.
   - On success, call `saveInstantRecipe(previewRecipe ?? recipe)`, close the modal, and either open/highlight the new recipe immediately without spawning a 4s polling job in `RecipeGenerationTracker.tsx`.
   - Preserve full fallback to the hardened GitHub Actions pipeline (`dispatchAddRecipeWorkflow` + `RecipeGenerationTracker.tsx`) with **zero overhead on the fast path**: (a) one-click fallback button whenever `/api/add-recipe` fails in URL mode due to network/timeout/`402`/`502`/`503`/`504`/`AI_PROVIDER_FAILED`/`AI_NOT_CONFIGURED`/`GITHUB_NOT_CONFIGURED`, and (b) an optional manual engine switch in Modal **Ustawienia** (*Szybki Vercel API* [default] vs *Awaryjny GitHub Actions*, persisted in `localStorage`) so the legacy workflow remains available anytime without slowing down normal additions.
8. **Light Hardening of GitHub Actions Fallback (`.github/workflows/add-recipe.yml` & `scripts/generate_recipe.py`)**:
   - Add `timeout-minutes: 5` to `generate-recipe` job in `.github/workflows/add-recipe.yml`.
   - Update invalid `GEMINI_MODELS` defaults in `add-recipe.yml` and `scripts/generate_recipe.py` to valid fast models (`gemini-2.5-flash,gemini-2.5-flash-lite`) and enforce sane HTTP/SDK request timeouts so the fallback workflow cannot hang indefinitely.
   - Keep `deploy-gh-pages` in `add-recipe.yml` intact (because `GITHUB_TOKEN` pushes inside Actions do not trigger `deploy.yml`).

### Out of Scope (Non-Goals)
- Migrating recipe deletion (`delete-recipe.yml` / `DeleteRecipeModal.tsx`) to a Vercel API route (remains on GitHub Actions; may be a separate future run).
- Replacing Git-as-database with an external database (Postgres/Neon/Supabase). `src/content/recipes/*.json` remains the single source of truth.
- Redesigning the visual theme, typography, catalog grid, or recipe detail view (`RecipeCatalog.tsx`, `RecipeDetailView.tsx`).
- Adding user accounts, OAuth login flows, or multi-tenant permissions beyond the existing single-cookbook PAT / Magic Link model.
- Headless browser (Playwright/Puppeteer) scraping inside Vercel serverless functions (too slow/heavy; blocked sites are explicitly handled via Paste Recipe Text fallback).

---

### Brownfield Reconnaissance

#### Module Dependency Map
```text
MainLayout.astro
  └─ RecipeWorkflowController.tsx (client:load, staticSlugs[])
       ├─ consumeMagicLinkFromUrl()          [src/utils/githubClient.ts]
       ├─ RecipeGenerationTracker.tsx        [polls GHA, calls saveInstantRecipe()]
       │    ├─ githubClient.ts               (fetchWorkflowDispatchRuns, fetchWorkflowRunJobs, fetchRecipeJsonFile)
       │    └─ instantRecipes.ts             (getStoredTrackerJob, saveTrackerJob, saveInstantRecipe)
       ├─ RecipeDetailView.tsx               (renders Instant Preview via #podglad-<slug>)
       └─ AddRecipeModal.tsx                 (URL form + Settings + Magic Link + Mobile FAB)
            ├─ githubClient.ts               (validateRecipeUrl, getGitHubToken, dispatchAddRecipeWorkflow, ...)
            └─ instantRecipes.ts             (saveTrackerJob, getStoredTrackerJob)

index.astro
  └─ RecipeCatalog.tsx (client:load)
       └─ listens to RECIPE_ADDED_EVENT / INSTANT_RECIPES_STORAGE_KEY [src/utils/instantRecipes.ts]

src/content.config.ts ──▶ src/schemas/recipe.ts (recipeSchema via astro/zod)
                           ▲
tests/unit/recipeSchema.test.ts (validates ALL committed src/content/recipes/*.json + local public/images/recipes/*)
```

#### Blast Radius
- **Build & Deployment Config**: `astro.config.mjs`, `package.json` (adding `@astrojs/vercel` or Vercel Function runtime dependencies — must NOT break `GITHUB_ACTIONS=true npm run build` or `npm run check`).
- **New Server Modules**: `POST /api/add-recipe` endpoint + modular server libraries under `src/server/` (or `api/` + shared helpers): URL cleaner/SSRF guard, HTML/JSON-LD/Jina scraper, 3-tier AI cascade client, parallel image verifier/persister/fallback searcher, GitHub REST/Git Data atomic committer, auth & CORS guard.
- **Modified Frontend Modules**:
  - `src/components/AddRecipeModal.tsx` (URL vs Paste Text mode switch, fast `/api/add-recipe` submit flow, inline loading state, `SCRAPE_BLOCKED` quick-switch CTA, fallback to GHA on API outage, updated PAT permissions help text).
  - `src/components/RecipeWorkflowController.tsx` (handle immediate recipe-added notification/auto-open option from `AddRecipeModal` while keeping `RecipeGenerationTracker` working for fallback GHA jobs).
  - `src/utils/githubClient.ts` (enhanced `validateRecipeUrl` / URL cleaner helper, preserving all existing exported function signatures and error codes).
  - New client helper `src/utils/recipeApiClient.ts` (calls `/api/add-recipe` with timeout, CORS target resolution for GitHub Pages vs Vercel, structured error mapping).
- **Modified Fallback Automation**: `.github/workflows/add-recipe.yml`, `scripts/generate_recipe.py`.
- **Untouched / Preserved**: `src/schemas/recipe.ts` (strictly preserved), `src/components/RecipeCatalog.tsx`, `src/components/RecipeDetailView.tsx`, `src/components/DeleteRecipeModal.tsx`, `src/pages/index.astro`, `src/pages/przepis/[slug].astro`, `src/utils/paths.ts`, `.github/workflows/deploy.yml`, `.github/workflows/ci.yml`.

#### Existing Contracts & Invariants
1. **GitHub Pages Dual-Build Invariant**: `GITHUB_ACTIONS=true npm run build` MUST succeed cleanly and output a purely static site in `dist/` with `base: '/Ulubione-przepisy-Kasi'` and zero SSR adapter errors. Conversely, local dev (`npm run dev`) and Vercel production builds MUST expose `POST /api/add-recipe`.
2. **Recipe Schema & Asset Integrity Invariant**:
   - Every committed `src/content/recipes/<slug>.json` MUST pass `recipeSchema.safeParse()` (`src/schemas/recipe.ts`) without modifying schema constraints (including `sourceUrl: z.string().url()`, `images.min(1)`, `slug` uniqueness).
   - Every local `/images/recipes/...` reference inside `images[].url` or `steps[].imageUrl` MUST exist in `public/images/recipes/...` in the exact same Git commit so `tests/unit/recipeSchema.test.ts` in CI never fails.
3. **Zero Re-Pairing Friction Invariant**: Existing devices paired via Magic Link (`localStorage` key `kasia_gh_token`, URL fragment `#token=...`) MUST work seamlessly against `POST /api/add-recipe` without requiring users to re-pair their iPhone.
4. **Instant Preview Event Contract**: Calling `saveInstantRecipe(recipe)` dispatches `kasia:recipe-added` (`RECIPE_ADDED_EVENT`) and persists to `kasia_instant_recipes`, automatically surfacing the recipe at the top of `RecipeCatalog.tsx` with the *"Nowość – właśnie dodano!"* badge.
5. **Existing Test Suite Invariant**: All 7 existing Vitest test files (38 tests) and existing Python `unittest` suites (`scripts/test_generate_recipe.py`, `scripts/test_delete_recipe.py`) MUST continue passing.

#### Characterization Test Plan
Before refactoring `AddRecipeModal.tsx` or `githubClient.ts` URL validation:
- Verify and preserve all 38 baseline Vitest tests (`tests/unit/githubClient.test.ts`, `tests/unit/instantRecipes.test.ts`, `tests/unit/recipeSchema.test.ts`, `tests/components/RecipeCatalog.test.tsx`, etc.) and Python `unittest` suites.
- Add characterization tests for `AddRecipeModal.tsx` (currently has no dedicated component test file in `tests/components/`) covering:
  - Modal open/close, token missing warning, settings view toggle, Magic Link display, and URL validation error states.
  - Existing `validateRecipeUrl` contract (rejecting empty, missing protocol, `ftp://`, `localhost`; accepting standard `http/https` URLs) before extending it with tracking-param stripping and duplicate-URL recovery.

---

### UI Surface Assessment
- **Visual UI In Scope**: `false`
- **Candidate UI Modules**: `None (not_applicable)`
- **Rationale**: This feature is primarily a backend serverless API, scraping, AI cascade, and GitHub persistence migration. The frontend changes are strictly confined to incremental form-state extensions inside the existing `AddRecipeModal.tsx` (a compact segmented tab toggle `"Z linku" | "Wklej tekst przepisu"`, a `<textarea>` + optional URL input in paste mode, an inline loading state, and a `SCRAPE_BLOCKED` mode-switch button). All additions reuse the exact existing Tailwind CSS v4 tokens (`#FAF8F5`, `#4A6B53`, `#EAE5DF`, `#1F2421`, `#FCF0F2`, `min-h-[44px]` touch targets, `rounded-xl`/`rounded-2xl` radii) and modal bottom-sheet layout without introducing new pages, visual worlds, or layout redesigns. Full `DESIGN.md` / Style Tiles / standalone HTML mockup prototyping is therefore unnecessary.

---

## 3. Actors, Permissions & Security Boundaries

### Actors
1. **Cookbook Owner / Paired Device (Kasia on iPhone Safari or Desktop)**: Holds a GitHub Fine-Grained PAT stored locally in `localStorage` (`kasia_gh_token`), provisioned manually or via Magic Link.
2. **Unauthenticated / Third-Party Visitor**: Can browse all statically prerendered recipes on Vercel or GitHub Pages, but MUST NOT be able to invoke LLM generation or commit recipes to the repository.

### Authentication & Authorization Boundary (`POST /api/add-recipe`)
- **Fail-Fast Auth Before Any Work**: Every `POST /api/add-recipe` request MUST authenticate and authorize the caller **before** performing any outbound HTTP fetch (scraping), AI provider call, or GitHub write.
- **Bearer Token Verification**:
  - Expect `Authorization: Bearer <token>`. Missing or malformed header -> HTTP `401 Unauthorized` (`code: "UNAUTHORIZED"`).
  - **Path A (Optional Shared API Secret)**: If `RECIPE_API_KEY` env var is configured and matches `<token>` via constant-time comparison (`crypto.timingSafeEqual`), authorize the request.
  - **Path B (Existing GitHub PAT — Default for Magic Link devices)**: Verify `<token>` against GitHub API (`GET https://api.github.com/user` with 5s timeout) and verify that the authenticated GitHub `login` is in the server allowlist `ALLOWED_GITHUB_USERS` (defaulting to `phxphoenix`, matching `GITHUB_CONFIG.owner`), OR verify `GET /repos/phxphoenix/Ulubione-przepisy-Kasi` returns `permissions.push === true || permissions.admin === true`.
  - Why this check is critical: `phxphoenix/Ulubione-przepisy-Kasi` is a **public** repository; merely checking `200 OK` on a public repo endpoint would allow *any* GitHub user's PAT to burn Vercel AI Gateway credits. Checking token ownership (`login` in allowlist) or `permissions.push` closes this gap completely while remaining 100% compatible with Kasia's existing `Actions: Read & Write` + `Contents: Read` Fine-Grained PAT!
- **GitHub Write Credentials**:
  - To commit `src/content/recipes/<slug>.json` (and optional `public/images/recipes/<slug>-*`), use server-side `GITHUB_TOKEN` (Vercel env var with `Contents: Read and write` scoped to `phxphoenix/Ulubione-przepisy-Kasi`) when configured.
  - If `GITHUB_TOKEN` is not set on Vercel, attempt the write with the caller's verified GitHub PAT (succeeds if the PAT has `Contents: Read and write`).
  - If GitHub returns `403` on write, return HTTP `403` `{ code: "GITHUB_WRITE_FORBIDDEN", message, recipe }` (clear instructions on enabling `Contents: Read & Write` or setting `GITHUB_TOKEN`).

### SSRF, Payload & CORS Hardening
- **SSRF Defense (for all user-supplied URLs and redirect hops)**:
  - Allow ONLY `http:` and `https:` protocols.
  - Reject loopback, private, link-local, carrier-grade NAT, and cloud metadata addresses before connecting (`localhost`, `*.local`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `::1`, `fc00::/7`, `fe80::/10`).
  - Perform DNS resolution (`dns.lookup(..., { all: true })`) and validate every resolved IPv4/IPv6 address against private/reserved CIDR ranges; disable automatic blind redirects (`redirect: 'manual'`) and re-validate every `Location` hop (max 5 redirects).
  - Apply the same SSRF validation to candidate image URLs before server-side image probing or ephemeral CDN downloading.
- **Request & Response Bounds**:
  - Reject request JSON payloads larger than `64 KB` (`413 Payload Too Large`).
  - Enforce `recipeText` length between `30` and `30,000` characters in paste-text mode.
  - Cap HTML downloads at `2 MB` and image downloads at `5 MB`.
  - Sanitize generated `slug` (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, max 80 chars) and image filenames to strictly prevent path traversal.
- **CORS Allowlist**:
  - Allow `OPTIONS` and `POST` strictly from allowlisted origins: `https://ulubione-przepisy-kasi.vercel.app`, `https://phxphoenix.github.io`, plus `http://localhost:*` / `http://127.0.0.1:*` in development (extensible via `ALLOWED_ORIGINS` env var).
  - Never reflect arbitrary `Origin` headers or use `*` for authenticated endpoints.
  - Return `Vary: Origin`.
- **Secret Hygiene**: Never log `Authorization` headers, PATs, or API keys (`AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`, `JINA_API_KEY`) in console logs or error payloads.

---

## 4. User Journeys / Functional Flows

### 1. Primary Flow: Fast URL Recipe Generation (Happy Path, ~4–8s)
1. Kasia opens the **Dodaj przepis** modal on `https://ulubione-przepisy-kasi.vercel.app` (or `https://phxphoenix.github.io/Ulubione-przepisy-Kasi/`).
2. She pastes a recipe URL (possibly containing `?fbclid=...`, `?utm_source=...`, or accidentally pasted twice) and taps **Wyciągnij przepis przez AI**.
3. Frontend cleans/validates the URL and sends `POST /api/add-recipe` (`{ mode: "url", url }`) with `Authorization: Bearer <kasia_gh_token>`.
4. Modal displays an inline animated progress state (e.g., *"Pobieram i przetwarzam przepis..."* with elapsed seconds) and disables closing during submission.
5. Backend:
   - Authenticates token -> cleans URL -> validates SSRF -> fetches HTML directly.
   - Extracts Schema.org `Recipe` JSON-LD (or rich article text `>= 400` chars + images) and **skips `r.jina.ai`**.
   - Calls Tier 1 AI (Vercel AI Gateway `google/gemini-2.5-flash`, compact JSON-LD prompt, 15s timeout) -> validates Polish metric JSON against `recipeSchema`.
   - Verifies top/chosen image candidates in parallel (`Promise.allSettled`, 4s timeout); persists any ephemeral CDN image (`fbcdn.net`, etc.) to `public/images/recipes/<slug>-main.<ext>`.
   - Checks unique slug against GitHub `src/content/recipes/` and commits JSON (+ any persisted image) in a single atomic commit to `main`.
   - Returns HTTP `201` with `{ recipe, previewRecipe, commitSha, provider, durationMs }`.
6. Frontend immediately calls `saveInstantRecipe(previewRecipe ?? recipe)`, closes the modal, shows a brief non-blocking success banner (or opens the recipe in Instant Preview directly), and the new recipe appears at the top of `RecipeCatalog` immediately.

### 2. Blocked Site Flow: Cloudflare / Private Post -> Paste Recipe Text Fallback
1. Kasia submits a URL hosted behind Cloudflare Bot Fight Mode (e.g., `simplehomeedit.com`) or a private Instagram/Facebook post.
2. Backend tries direct fetch (gets 403/challenge) -> tries `r.jina.ai` fallback (also blocked or empty) -> returns HTTP `422` `{ code: "SCRAPE_BLOCKED", message: "Ta strona blokuje automatyczne pobieranie...", sourceUrl }`.
3. `AddRecipeModal.tsx` shows the error alert with a prominent action button: **Wklej tekst przepisu ręcznie**.
4. Clicking the button switches the modal tab to **Wklej tekst przepisu**, pre-fills the optional **Link źródłowy** field with the blocked URL, and focuses the recipe text `<textarea>`.
5. Kasia copies the recipe text from her browser/Facebook app, pastes it into the textarea, and clicks **Wyciągnij przepis przez AI**.
6. Frontend sends `POST /api/add-recipe` (`{ mode: "text", recipeText, sourceUrl? }`).
7. Backend skips web scraping, invokes the 3-tier AI cascade (~2–4s), runs parallel Wikimedia/Wikipedia/Openverse image search using `imageSearchQueries`, commits the JSON to GitHub, and returns HTTP `201` with the complete Polish recipe.

### 3. Direct Paste Recipe Text Flow
1. Kasia opens **Dodaj przepis**, taps the **Wklej tekst** tab directly, pastes a family recipe or text copied from Messenger/WhatsApp (with or without an optional source URL), and submits.
2. If no `sourceUrl` is provided, backend populates `sourceUrl: "https://ulubione-przepisy-kasi.vercel.app/przepis/<slug>"` and `sourceDomain: "własny przepis"` so all `recipeSchema` validations pass seamlessly.

### 4. Graceful Degradation Flow: Credit Exhaustion / Vercel API Outage -> Free Cascade & GitHub Actions Fallback
1. **Level 1 (Inside `/api/add-recipe`, ~5–9s, \$0)**: If Vercel AI Gateway's \$5/mo credit is exhausted by other apps, Tier 1 returns HTTP `402`/`403` in ~150ms and `aiCascade.ts` fails over immediately (zero retry) to OpenRouter `:free` -> Groq -> Direct Google Gemini API (`GEMINI_API_KEY`), keeping full serverless speed with zero user friction. Setting `AI_GATEWAY_ENABLED=false` skips Tier 1 with 0ms overhead.
2. **Level 2 (Legacy GitHub Actions Fallback, zero overhead on fast path)**: If `POST /api/add-recipe` fails in URL mode due to network outage, timeout, `402`/`502`/`503`/`504`, `AI_PROVIDER_FAILED`, `AI_NOT_CONFIGURED`, or `GITHUB_NOT_CONFIGURED`, `AddRecipeModal.tsx` displays the error alongside a one-click button **Uruchom w tle przez GitHub Actions (tryb awaryjny)** which dispatches the hardened `add-recipe.yml` workflow and hands off to `RecipeGenerationTracker.tsx`. Users can also optionally toggle *"Awaryjny tryb GitHub Actions"* inside the modal's **Ustawienia** view (defaults to fast Vercel API).

---

## 5. Acceptance Criteria (Traceability Source)

- **AC-1 (Fast URL Happy Path & Instant Preview)**:
  Given an authorized request `POST /api/add-recipe` with `{ mode: "url", url }` pointing to a recipe page containing valid Schema.org `Recipe` JSON-LD and a valid image,
  When the endpoint executes,
  Then it skips `r.jina.ai`, sends a compact JSON-LD payload to the AI provider, verifies candidate images in parallel, commits `src/content/recipes/<slug>.json` to GitHub `main`, returns HTTP `201` with a `recipeSchema`-valid `Recipe`, and `AddRecipeModal.tsx` saves it via `saveInstantRecipe()` without starting a GitHub Actions polling loop.

- **AC-2 (URL Cleaning & Duplicate Paste Recovery)**:
  Given a URL containing tracking parameters (`?fbclid=abc&utm_source=ig&keep=1`) or an accidentally duplicated URL string (`https://example.com/przepishttps://example.com/przepis`),
  When validated by the frontend helper or processed by `POST /api/add-recipe`,
  Then tracking parameters (`fbclid`, `utm_*`, `igsh`, `igshid`, `gclid`) are stripped while preserving meaningful query parameters (`keep=1`), identical concatenated duplicate URLs are normalized to a single URL, and distinct concatenated URLs or non-HTTP(S) URLs are rejected with HTTP `400` (`code: "INVALID_URL"`).

- **AC-3 (Conditional `r.jina.ai` Fallback & `SCRAPE_BLOCKED` Detection)**:
  Given a URL where direct HTML fetch returns HTTP `403` or a Cloudflare challenge page (*"Just a moment..."*, *"verify you are human"*),
  When `POST /api/add-recipe` attempts `r.jina.ai` fallback and it also fails or yields `< 120` usable recipe characters / challenge text,
  Then the API returns HTTP `422` with `{ code: "SCRAPE_BLOCKED", message, sourceUrl }` within the bounded scrape timeout and invokes zero AI providers; conversely, when direct HTML already contains valid JSON-LD `Recipe` or `>= 400` chars of article text with `>= 1` valid image, `r.jina.ai` is NOT called.

- **AC-4 (Multi-Tier AI Cascade with Hard Timeouts & Zero-Retry `402` Credit-Exhaustion Failover)**:
  Given Tier 1 (Vercel AI Gateway `google/gemini-2.5-flash`) fails with HTTP `402` (credit/spend quota exhausted), `403`, `429`, `5xx`, or exceeds its `15s` timeout (or is bypassed via `AI_GATEWAY_ENABLED=false`),
  When `POST /api/add-recipe` processes the recipe,
  Then it immediately (with zero retry/sleep on Tier 1) falls back to Tier 2 (OpenRouter configured `:free` cascade) and, if Tier 2 fails, to Tier 3 (Groq) and Tier 4 (Direct Google Gemini Developer API if configured), returning HTTP `201` with the winning `provider` metadata; if all configured providers fail, it returns HTTP `502` with `{ code: "AI_PROVIDER_FAILED", message }` and never hangs past the bounded timeout.

- **AC-5 (Parallel Image Verification, Ephemeral CDN Atomic Commit & Fallback Search)**:
  Given a recipe referencing an ephemeral CDN image URL (e.g., `scontent.xx.fbcdn.net/...?oe=...`),
  When `POST /api/add-recipe` finalizes the recipe,
  Then image verification probes run in parallel (`Promise.allSettled`) on at most 6 candidates, the ephemeral image is persisted to `public/images/recipes/<slug>-main.<ext>` in the **same single atomic GitHub commit** as `src/content/recipes/<slug>.json`, `recipe.images[0].url` stores `/images/recipes/<slug>-main.<ext>`, and `previewRecipe.images[0].url` resolves to a valid immediately renderable URL (`raw.githubusercontent.com/.../<commitSha>/...`).
  And when zero valid source images exist, fallback search queries Wikimedia/Wikipedia/Openverse in parallel (defaulting to `/favicon.svg` if none pass verification) so `images.length >= 1` always holds.

- **AC-6 (Paste Recipe Text Mode — With & Without Source URL)**:
  Given an authorized request `POST /api/add-recipe` with `{ mode: "text", recipeText, sourceUrl? }` where `recipeText` is between `30` and `30,000` characters,
  When processed,
  Then web scraping is bypassed completely, the AI cascade transforms the pasted text into a Polish metric `recipeSchema`-valid `Recipe`, fallback image search provides a valid main image, `sourceUrl` defaults to a valid `https://ulubione-przepisy-kasi.vercel.app/przepis/<slug>` with `sourceDomain: "własny przepis"` when omitted, and the recipe is committed to GitHub and returned with HTTP `201`.
  And if `recipeText` is `< 30` chars or `> 30,000` chars, the API returns HTTP `400` (`code: "INVALID_TEXT"`).

- **AC-7 (AddRecipeModal UX — Mode Switch, `SCRAPE_BLOCKED` Recovery & GHA Fallback)**:
  Given a user interacts with `AddRecipeModal.tsx`,
  When:
  - the user switches between **Z linku** and **Wklej tekst przepisu**, the corresponding inputs and validation rules are shown;
  - `POST /api/add-recipe` returns `SCRAPE_BLOCKED`, the error banner presents a button that switches to **Wklej tekst przepisu** and preserves the entered URL in the optional source URL input;
  - `POST /api/add-recipe` returns `201`, `saveInstantRecipe` is called immediately, the modal closes, and the user can view the recipe immediately;
  - `POST /api/add-recipe` fails with a network/timeout/`402`/`502`/`503`/`504`/`AI_PROVIDER_FAILED`/`AI_NOT_CONFIGURED`/`GITHUB_NOT_CONFIGURED` error in URL mode, the modal offers a one-click fallback trigger to dispatch GitHub Actions (`dispatchAddRecipeWorkflow`); and toggling the optional *"Awaryjny tryb GitHub Actions"* setting in Modal **Ustawienia** routes URL submissions directly to `dispatchAddRecipeWorkflow` while leaving the default fast Vercel API path unaffected (zero overhead).

- **AC-8 (AuthZ Boundary — Fail-Fast Rejection of Unauthenticated & Unauthorized Callers)**:
  Given a request to `POST /api/add-recipe` with (a) no `Authorization` header, (b) an invalid GitHub token (`401` from GitHub), or (c) a valid GitHub token belonging to an unauthorized third-party user not in `ALLOWED_GITHUB_USERS` and without push access to `phxphoenix/Ulubione-przepisy-Kasi`,
  When received by the endpoint,
  Then it rejects the request with HTTP `401` or `403` (`code: "UNAUTHORIZED"` or `"FORBIDDEN"`) **before** performing any scraping fetch, AI provider call, or GitHub write.

- **AC-9 (SSRF & Input Security Boundary)**:
  Given an authorized request to `POST /api/add-recipe` with a URL targeting `http://127.0.0.1/admin`, `http://169.254.169.254/latest/meta-data/`, `http://10.0.0.5/internal`, `http://[::1]/`, `file:///etc/passwd`, or a public URL that redirects (`302`) to a private/link-local IP,
  When processed,
  Then the endpoint blocks the fetch before connecting and returns HTTP `400` (`code: "BLOCKED_URL"`).

- **AC-10 (Strict CORS Allowlist for GitHub Pages Mirror)**:
  Given an `OPTIONS` preflight or `POST /api/add-recipe` request from `Origin: https://phxphoenix.github.io` or `Origin: https://ulubione-przepisy-kasi.vercel.app`,
  Then the response includes `Access-Control-Allow-Origin` matching that exact origin and `Vary: Origin`.
  And given a request from an untrusted origin (`Origin: https://evil.example`),
  Then no `Access-Control-Allow-Origin` header is emitted.

- **AC-11 (Dual-Target Build Invariant — Vercel Hybrid & GitHub Pages Static)**:
  Given the repository build commands:
  - `GITHUB_ACTIONS=true npm run build` completes with exit code `0`, generates pure static HTML for `/` and `/przepis/<slug>` under `dist/` with `base: '/Ulubione-przepisy-Kasi'`, and has zero Astro adapter errors.
  - Standard Vercel build (`npm run build` without `GITHUB_ACTIONS=true`) completes with exit code `0`, statically prerenders `/` and `/przepis/<slug>`, and exposes `POST /api/add-recipe` as a Vercel Node.js serverless function.

- **AC-12 (Unique Slug Generation & Schema Integrity)**:
  Given a recipe whose generated title slug already exists in `src/content/recipes/` on GitHub `main`,
  When `POST /api/add-recipe` commits the new recipe,
  Then it deterministically appends a numeric suffix (`-2`, `-3`, ...) so existing recipes are never overwritten, validates the final object against `recipeSchema`, and ensures `id === slug` and `images.filter(i => i.isMain).length === 1`.

- **AC-13 (Hardened GitHub Actions Fallback Workflow & Regression Suite)**:
  Given `.github/workflows/add-recipe.yml` and `scripts/generate_recipe.py`,
  Then `generate-recipe` job defines `timeout-minutes: 5`, uses valid fast default Gemini models (`gemini-2.5-flash,gemini-2.5-flash-lite`) instead of non-existent 3.x names, and all existing tests (`npm test`, `npm run check`, `npm run test:py`) pass alongside new unit/API/component tests.

---

## 6. Data, Migration & Non-Functional Requirements

### Data & Schema Impact
- **Zero Breaking Schema Changes**: `src/schemas/recipe.ts` (`recipeSchema`) and `src/content/recipes/*.json` format remain 100% backward-compatible.
- **No Database Migration**: Recipes continue to live as validated JSON files in `src/content/recipes/<slug>.json` with optional persisted images in `public/images/recipes/<slug>-*.<ext>`.
- **Zero Client Storage Migration**: Existing `localStorage` keys (`kasia_gh_token`, `kasia_instant_recipes`, `kasia_deleted_recipes`, `kasia_recipe_tracker_job`) remain unchanged.

### Performance & Timeout Budgets (`POST /api/add-recipe`)
| Stage | Target (p50) | Hard Timeout / Cap |
| --- | --- | --- |
| Auth verification (GitHub `/user` or `RECIPE_API_KEY`) | ~150 ms | `5s` |
| Direct HTML fetch + JSON-LD/DOM parse | ~400–900 ms | `8s` (max 2 MB) |
| Conditional `r.jina.ai` fallback (skipped on rich HTML/JSON-LD) | `0 ms` (skipped) / ~2–4s when needed | `10s` |
| AI Generation — Tier 1 (Vercel AI Gateway `google/gemini-2.5-flash`) | ~2–4s | `15s` |
| AI Generation — Tier 2/3 Fallback (OpenRouter / Groq / Gemini) | ~3–6s (only on Tier 1 failure) | `15s` per tier |
| Parallel image verification (up to 6 candidates) + optional persist | ~300–800 ms | `4s` per probe, `5 MB` cap |
| Fallback image search (only when 0 source images) | ~800 ms | `5s` total |
| GitHub atomic commit (`main`) | ~400–900 ms | `10s` |
| **Total End-to-End (Typical URL with JSON-LD)** | **4–8 seconds** | **60s Vercel `maxDuration`** |
| **Total End-to-End (Paste Recipe Text)** | **3–5 seconds** | **60s Vercel `maxDuration`** |

### Vercel Environment Variables
| Variable | Required | Default / Notes |
| --- | --- | --- |
| `AI_GATEWAY_API_KEY` | Recommended (Tier 1) | Vercel AI Gateway key (`https://ai-gateway.vercel.sh/v1`) |
| `AI_GATEWAY_MODEL` | Optional | `google/gemini-2.5-flash` |
| `OPENROUTER_API_KEY` | Optional (Tier 2) | OpenRouter fallback (`https://openrouter.ai/api/v1`) |
| `OPENROUTER_MODELS` | Optional | Comma-separated `:free` fast model cascade |
| `GROQ_API_KEY` | Optional (Tier 3) | Groq Cloud fallback (`https://api.groq.com/openai/v1`) |
| `GEMINI_API_KEY` | Optional (Tier 3) | Direct Google Gemini API fallback (`gemini-2.5-flash`) |
| `GITHUB_TOKEN` | Recommended | Fine-Grained PAT with `Contents: Read and write` on `phxphoenix/Ulubione-przepisy-Kasi` (falls back to caller's PAT if unset) |
| `ALLOWED_GITHUB_USERS` | Optional | `phxphoenix` (comma-separated allowed GitHub logins) |
| `RECIPE_API_KEY` | Optional | Optional shared secret alternative for API auth |
| `JINA_API_KEY` | Optional | Sent as `Authorization: Bearer` only when `r.jina.ai` fallback runs |
| `ALLOWED_ORIGINS` | Optional | Defaults to `https://ulubione-przepisy-kasi.vercel.app,https://phxphoenix.github.io` |

*(At least one AI provider key — `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, or `GEMINI_API_KEY` — must be configured in Vercel; otherwise the endpoint returns HTTP `503` `code: "AI_NOT_CONFIGURED"`.)*

### Observability & Error Reporting
- Structured JSON server logs (`console.info` / `console.error`) on Vercel Functions emitting: `requestId`, `mode`, `sourceDomain`, `scrapeStrategy` (`direct_jsonld` | `direct_html` | `jina` | `paste_text` | `blocked`), `aiProvider`, `aiModel`, `imagesPersistedCount`, `fallbackImageUsed`, `commitSha`, `durationMs`, and stage timings — strictly redacting tokens/secrets and raw pasted user content.
- Machine-readable API error envelope: `{ code, message, sourceUrl?, retryable?, details? }` with clear Polish user-facing `message` strings.

### Accessibility & Mobile Ergonomics
- New segmented mode tabs (`Z linku` / `Wklej tekst przepisu`) in `AddRecipeModal.tsx` MUST use `role="tablist"` / `role="tab"` / `aria-selected`, maintain `>= 44px` touch target height for iPhone Safari, preserve `font-size: 16px` (`text-base sm:text-sm`) on inputs/textareas to prevent iOS Safari auto-zoom, and retain Escape-key / backdrop close safety (blocked while actively generating).

---

## 7. Open Questions

None — all product and technical defaults are resolved cleanly against the brownfield codebase:
- **Auth & Zero Re-Pairing**: Reuses existing `kasia_gh_token` via `Authorization: Bearer` verified against `ALLOWED_GITHUB_USERS` (`phxphoenix`), paired with server-side `GITHUB_TOKEN` (with fallback to caller's PAT) for atomic GitHub commits.
- **Paste Text `sourceUrl` Schema Compatibility**: Defaults omitted `sourceUrl` to `https://ulubione-przepisy-kasi.vercel.app/przepis/<slug>` and `sourceDomain: "własny przepis"` so `src/schemas/recipe.ts` remains 100% unchanged.
- **UI Scope**: `Visual UI In Scope: false` — incremental form enhancement strictly matching `AddRecipeModal.tsx`'s existing Tailwind design system.
