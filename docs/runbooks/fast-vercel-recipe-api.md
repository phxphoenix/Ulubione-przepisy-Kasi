# Operational Runbook: `fast-vercel-recipe-api`

- **Release / PR**: `v0.1.0` (`feat/fast-vercel-recipe-api`)
- **Owner / On-Call**: `phxphoenix` (Project Owner)
- **Risk Tier**: `high` (`S1`, `S3`, `S4`: AuthZ, SSRF, AI provider keys, atomic `main` branch writes)
- **Affected Services / Datastores**:
  - Vercel Serverless Node.js Function (`api/add-recipe.ts`, `maxDuration: 60`)
  - AI Providers (`Vercel AI Gateway`, `OpenRouter :free`, `Groq`, `Direct Gemini API`)
  - GitHub REST & Git Data API (`phxphoenix/Ulubione-przepisy-Kasi`, `main` branch)
  - GitHub Actions fallback workflow (`.github/workflows/add-recipe.yml`)
  - Static web frontends on Vercel (`ulubione-przepisy-kasi.vercel.app`) and GitHub Pages (`phxphoenix.github.io/Ulubione-przepisy-Kasi`)

---

## 1. Required Vercel Environment Variables

Configure these in **Vercel Project Settings -> Environment Variables** (verify in `Preview` before promoting to `Production`):

| Variable | Required | Default / Notes |
| :--- | :---: | :--- |
| `AI_GATEWAY_API_KEY` | Recommended (Tier 1) | Vercel AI Gateway key (`https://ai-gateway.vercel.sh/v1`); `VERCEL_OIDC_TOKEN` is also accepted automatically on Vercel deployments. HTTP `402`/`403` credit exhaustion fails over immediately (~150ms, zero retry) to Tier 2/3. |
| `AI_GATEWAY_ENABLED` | Optional | `true`. Set to `false` to bypass Tier 1 with 0ms overhead (kill-switch to preserve Vercel AI Gateway credits). |
| `AI_GATEWAY_MODEL` | Optional | `google/gemini-2.5-flash` |
| `OPENROUTER_API_KEY` | Optional (Tier 2) | OpenRouter fallback (`https://openrouter.ai/api/v1`) — `$0.00` on `:free` models. |
| `OPENROUTER_MODELS` | Optional | `google/gemma-4-26b-a4b-it:free,google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free,openrouter/free` |
| `GROQ_API_KEY` | Optional (Tier 3) | Groq Cloud fallback (`https://api.groq.com/openai/v1`). |
| `GROQ_MODEL` | Optional | `llama-3.3-70b-versatile` |
| `GEMINI_API_KEY` | Optional (Tier 3) | Direct Google Gemini API fallback (`gemini-2.5-flash`, sent via `x-goog-api-key` header). |
| `GITHUB_TOKEN` | Recommended | Fine-Grained PAT scoped strictly to `phxphoenix/Ulubione-przepisy-Kasi` with `Contents: Read and write`. Falls back to caller's verified PAT if unset. |
| `ALLOWED_GITHUB_USERS` | Optional | `phxphoenix` (comma-separated allowed GitHub logins). |
| `RECIPE_API_KEY` | Optional | Optional shared secret alternative for API auth (verified with SHA-256 `timingSafeEqual`). |
| `JINA_API_KEY` | Optional | Sent as `Authorization: Bearer` only when `r.jina.ai` fallback runs (stripped on cross-origin redirects). |
| `ALLOWED_ORIGINS` | Optional | Comma-separated additional origins merged with `https://ulubione-przepisy-kasi.vercel.app` and `https://phxphoenix.github.io`. Localhost dev origins are automatically disabled when `VERCEL_ENV === 'production'`. |

> **Precondition**: At least one AI provider key (`AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, or `GEMINI_API_KEY`) must be configured, otherwise the endpoint returns `503 AI_NOT_CONFIGURED`.

---

## 2. Key Signals, Telemetry, SLOs & Alerts

- **Structured JSON Logs (`src/server/logger.ts`)**:
  - View in **Vercel Dashboard -> Logs** filtered by path `/api/add-recipe`.
  - Every request emits single-line structured JSON with:
    - `requestId` (`crypto.randomUUID()`), `authMethod`, `mode` (`url` | `text`), `sourceDomain`
    - `scrapeStrategy` (`direct_jsonld` | `direct_html` | `jina` | `paste_text` | `blocked`)
    - `aiProvider` (`vercel-ai-gateway` | `openrouter` | `groq` | `gemini`), `aiModel`
    - `imagesPersistedCount`, `fallbackImageUsed`, `commitSha`
    - `durationMs` and per-stage `timingsMs`
  - **Redaction Invariant**: Sensitive keys (`authorization`, `token`, `apiKey`, `secret`, `recipeText`, `password`), JWTs (`eyJ...`), and `jina_` tokens are stripped/redacted automatically. Confirm zero tokens or raw pasted text appear in log entries.
- **AI Gateway Telemetry**:
  - Inspect Tier-1 token spend, latency, and `402` quota status in **Vercel Dashboard -> AI Gateway -> Logs**.
- **Target SLIs / SLOs**:
  - URL mode latency p50: `4–8s` (hard function cap `60s`, internal deadline `50s`)
  - Paste-text mode latency p50: `3–5s`
  - Unexpected `5xx` error rate: `< 10%` across real recipe additions
  - `401`/`403` false positives for paired Magic Link / owner devices: `0`
- **Health & Preflight Checks**:
  - `OPTIONS /api/add-recipe` (CORS preflight readiness)
  - Unauthenticated `POST /api/add-recipe` (fail-fast `401 UNAUTHORIZED` auth boundary verification)

---

## 3. Progressive Rollout Steps (Preview -> Production)

1. **Stage 1 — Vercel Preview Verification**:
   - Configure required environment variables in the Vercel **Preview** scope for PR `feat/fast-vercel-recipe-api`.
   - Run all Post-Deploy Smoke Checks (Section 4) against the Preview URL (`https://<preview-host>/api/add-recipe`).
   - Confirm:
     - Unauthenticated `POST` returns `401 UNAUTHORIZED`.
     - GitHub Pages `OPTIONS` preflight returns `204` with `Access-Control-Allow-Origin: https://phxphoenix.github.io` and `Vary: Origin`.
     - Live JSON-LD recipe URL returns `201` in `< 10s` with `scrapeStrategy: "direct_jsonld"` and zero GHA polling.
     - Cloudflare-blocked URL returns `422 SCRAPE_BLOCKED` with zero AI calls and triggers one-click Paste Text recovery in the modal.
     - Paste Recipe Text returns `201` in `< 8s`.
2. **Stage 2 — Production Env Configuration & Merge**:
   - Copy verified environment variables to Vercel **Production** scope (`GITHUB_TOKEN`, AI provider keys, optional `AI_GATEWAY_ENABLED`).
   - Merge PR into `main`; verify both Vercel Production deployment and GitHub Pages (`GITHUB_ACTIONS=true`) workflow succeed.
3. **Stage 3 — Production Soak & Verification**:
   - Execute Section 4 smoke checks against `https://ulubione-przepisy-kasi.vercel.app/api/add-recipe` and confirm one live recipe addition via the UI on both Vercel and GitHub Pages.
4. **Abort Criteria**:
   - Immediately roll back or disable Tier-1 Gateway if:
     - Paired Magic Link devices encounter unexpected `401`/`403` errors.
     - Real additions experience `> 10%` `5xx` error rate or frequent timeouts.
     - Any unauthorized commit appears on `main`.

---

## 4. Post-Deploy Smoke Checks

Execute immediately after Preview and Production deployments:

```bash
# 1. Verify GitHub Pages CORS preflight (expect HTTP 204, ACAO=https://phxphoenix.github.io, Vary: Origin)
curl -i -X OPTIONS \
  -H "Origin: https://phxphoenix.github.io" \
  -H "Access-Control-Request-Method: POST" \
  "https://ulubione-przepisy-kasi.vercel.app/api/add-recipe"

# 2. Verify untrusted Origin is NOT reflected (expect HTTP 204 with NO Access-Control-Allow-Origin header)
curl -i -X OPTIONS \
  -H "Origin: https://evil.example" \
  -H "Access-Control-Request-Method: POST" \
  "https://ulubione-przepisy-kasi.vercel.app/api/add-recipe"

# 3. Verify fail-fast AuthZ rejects unauthenticated requests (expect HTTP 401 {"code":"UNAUTHORIZED",...})
curl -i -X POST \
  -H "Content-Type: application/json" \
  -d '{"mode":"url","url":"https://example.com"}' \
  "https://ulubione-przepisy-kasi.vercel.app/api/add-recipe"
```

**UI Smoke Checks (Owner / Paired Device)**:
1. Open `https://ulubione-przepisy-kasi.vercel.app` (and `https://phxphoenix.github.io/Ulubione-przepisy-Kasi/`).
2. Submit one standard JSON-LD recipe URL: confirm completion in `< 10s`, Instant Preview renders immediately, and zero GitHub Actions tracker polling starts.
3. Switch to **Wklej tekst przepisu** tab and submit a pasted Polish recipe: confirm `201`, Instant Preview renders, and `src/content/recipes/<slug>.json` is committed to `main`.
4. Confirm structured JSON log entry in Vercel Logs contains `requestId`, `durationMs`, `aiProvider`, and `scrapeStrategy` with zero leaked tokens or recipe text.

---

## 5. Deterministic Rollback & Mitigation

### 1. Immediate Mitigation (Zero-Deploy Kill-Switches)
- **Disable Vercel AI Gateway only (0ms Tier-1 bypass, keep OpenRouter/Groq/Gemini active)**:
  ```bash
  # In Vercel Dashboard -> Settings -> Environment Variables (or Vercel CLI):
  vercel env add AI_GATEWAY_ENABLED production   # set value: false
  vercel --prod
  ```
- **Switch client immediately to GitHub Actions fallback (per-device, zero deploy)**:
  - Open **Dodaj przepis -> Ustawienia** -> select **Awaryjny GitHub Actions** (`localStorage` key `kasia_recipe_engine_mode = "gha"`).
  - Alternatively, if Vercel API returns `502`/`503`/`504` or network error, click **"Uruchom w tle przez GitHub Actions (tryb awaryjny)"** directly in the modal error banner.

### 2. Instant Deployment Rollback (Vercel / Git)
- **Vercel Dashboard (fastest, ~5s)**: Open **Deployments** -> select previous known-good production deployment -> **Promote to Production**.
- **Git Revert (full code rollback)**:
  ```bash
  git revert -m 1 <merge-commit-sha>
  git push origin main
  ```

### 3. Data & Migration Compatibility Note
- **Zero database or schema migrations**: `src/schemas/recipe.ts` and `src/content/recipes/*.json` are 100% backward-compatible. All `localStorage` keys (`kasia_github_token`, instant recipes) remain untouched. Rolling back requires zero data cleanup.

### 4. Post-Rollback Verification
- Re-run `curl` checks (or verify legacy static site loads cleanly on Vercel and GitHub Pages).
- Verify `.github/workflows/add-recipe.yml` dispatches and completes cleanly within its 5-minute timeout cap.
