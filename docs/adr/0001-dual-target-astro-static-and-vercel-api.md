# ADR-0001: Dual-Target Astro 5 Static Build with Native Vercel Serverless Function

- **Status**: Accepted
- **Date**: 2027-01-01
- **Related Spec**: `docs/specs/fast-vercel-recipe-api.md`

## Context
**Ulubione przepisy Kasi** builds and deploys to two hosting targets from the same repository:
1. **GitHub Pages** (`GITHUB_ACTIONS=true npm run build`), requiring a purely static `dist/` output with `base: '/Ulubione-przepisy-Kasi'` and zero SSR adapter coupling.
2. **Vercel** (`npm run build`), serving the statically prerendered Astro 5 catalog and recipe detail pages alongside the new `POST /api/add-recipe` serverless endpoint (`maxDuration: 60` seconds).

In Astro 5, `output: 'hybrid'` was removed. Placing `export const prerender = false` inside `src/pages/api/add-recipe.ts` causes `astro build` to fail with `NoAdapterInstalled` whenever the build target runs without an adapter (such as GitHub Pages CI). Furthermore, `src/schemas/recipe.ts` imports `astro/zod` (an Astro virtual module), which is unavailable inside standalone Node.js serverless runtimes outside Astro's Vite pipeline.

## Decision
We adopt **Vercel Native Root Serverless Functions (`api/add-recipe.ts`)** on the default **Node.js (Fluid Compute)** runtime:
1. **Endpoint Placement**: Expose `POST /api/add-recipe` and `OPTIONS /api/add-recipe` via named Web Standard exports (`export async function POST(request: Request): Promise<Response>` and `export async function OPTIONS(request: Request): Promise<Response>`) in root `api/add-recipe.ts`. Do **not** export `runtime = 'edge'` (full Node.js APIs are required for `node:crypto` constant-time secret verification and `node:dns/promises` SSRF resolution).
2. **Timeout Configuration**: Declare `vercel.json` at the repo root with:
   ```json
   {
     "$schema": "https://openapi.vercel.sh/vercel.json",
     "functions": {
       "api/add-recipe.ts": {
         "maxDuration": 60
       }
     }
   }
   ```
   No legacy `memory` field is set (Fluid Compute manages instance sizing automatically).
3. **Pure Static `astro.config.mjs`**: Keep `astro.config.mjs` 100% adapter-free and static for **both** GitHub Pages and Vercel builds.
4. **Framework-Agnostic Server Modules**:
   - Place server domain modules under `src/server/` using relative imports (no `@/` path aliases and no `astro:*` virtual modules or UI packages like `lucide-react`).
   - Place shared client/server HTTP DTOs in `src/types/addRecipeApi.ts` and shared pure URL cleaning logic in `src/utils/urlCleaner.ts` (zero Node or browser-only globals).
   - Add standalone `zod` (matching Astro's resolved `3.25.x` line) and `cheerio` (`^1.0.0`, pure JS HTML5 parser) to `package.json` `dependencies`.
   - Keep `src/schemas/recipe.ts` untouched (per spec invariant) and mirror its exact validation contract in `src/server/recipeSchema.ts`, enforced by a dedicated schema-parity unit test (`tests/unit/serverContracts.test.ts`).
5. **Local Development & Origin Resolution**:
   - On Vercel prod/preview and `vercel dev`, `src/utils/recipeApiClient.ts` sends requests to same-origin `/api/add-recipe`.
   - On `phxphoenix.github.io`, it targets `https://ulubione-przepisy-kasi.vercel.app/api/add-recipe` via strict CORS allowlist (overrideable via `PUBLIC_RECIPE_API_URL` for local/staging testing).
   - Use `// @vitest-environment node` for API/server Vitest suites so `api/add-recipe.ts` is unit-tested directly as a `Request -> Response` function.

## Alternatives Considered
1. **Conditional `@astrojs/vercel` adapter in `astro.config.mjs` + `src/pages/api/add-recipe.ts`**:
   - *Pros*: Unified Astro endpoint routing during `astro dev`; direct `astro/zod` reuse.
   - *Cons*: Astro 5 throws `NoAdapterInstalled` on pure static builds unless `src/pages/api/` is excluded/mutated dynamically during GitHub Actions; introduces `@astrojs/vercel` build/runtime dependency; couples server handlers to Astro's Vite module graph. Rejected due to higher fragility and blast radius.
2. **Vercel Edge Runtime (`runtime: 'edge'`)**:
   - *Pros*: Marginally smaller cold-start bundle.
   - *Cons*: Vercel explicitly recommends migrating off Edge to Node.js on Fluid Compute; no `node:dns/promises` for DNS-resolved SSRF blocking; no `node:crypto` native helpers; 1 MB gzipped Hobby limit; 25s first-byte ceiling. Rejected.
3. **Python Serverless Function (`api/add_recipe.py`) reusing `scripts/generate_recipe.py`**:
   - *Pros*: Reuses existing Python scraper/Pydantic logic.
   - *Cons*: Existing Python script was designed for multi-minute CLI execution with synchronous loops and heavy sequential fallbacks; mixing Python and TS builds complicates dual-target CI and loses direct TypeScript type sharing with `AddRecipeModal.tsx`. Rejected; `scripts/generate_recipe.py` remains as the hardened GitHub Actions fallback.

## Consequences
- **Positive**: Zero changes to `astro.config.mjs` or `src/schemas/recipe.ts`; guaranteed `NoAdapterInstalled`-free GitHub Pages CI builds; tiny, dependency-light Node.js function bundle (`zod` + `cheerio` only); direct `Request -> Response` Vitest integration testing; full Fluid Compute Node.js capabilities.
- **Trade-offs & Risks**: Schema rules exist in both `src/schemas/recipe.ts` (`astro/zod`) and `src/server/recipeSchema.ts` (standalone `zod`); mitigated by mandatory parity tests in `tests/unit/serverContracts.test.ts`. Running `POST /api/add-recipe` locally requires `vercel dev` (or setting `PUBLIC_RECIPE_API_URL`) rather than bare `astro dev`.
- **Compliance / Guardrails**: CI runs both `npm run build` and `GITHUB_ACTIONS=true npm run build` checks plus `tests/unit/serverContracts.test.ts` parity assertions. Server files must never import `astro:*` or `lucide-react`.
