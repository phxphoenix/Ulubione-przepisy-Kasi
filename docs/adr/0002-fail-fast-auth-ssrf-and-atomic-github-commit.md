# ADR-0002: Fail-Fast AuthZ, DNS-Resolved SSRF Defense & Atomic GitHub Persistence

- **Status**: Accepted
- **Date**: 2027-01-01
- **Related Spec**: `docs/specs/fast-vercel-recipe-api.md`

## Context
`POST /api/add-recipe` is a public HTTP endpoint on Vercel that invokes outbound web scraping, paid/metered AI APIs (Vercel AI Gateway, OpenRouter, Groq, Gemini), and writes commits directly to the `main` branch of the **public** repository `phxphoenix/Ulubione-przepisy-Kasi`.

Key threats that must be neutralized without forcing Kasia to re-pair existing Magic Link devices:
1. **Arbitrary PAT Abuse**: Because the repository is public, checking `GET /repos/phxphoenix/Ulubione-przepisy-Kasi` for HTTP `200` would let *any* valid GitHub user's PAT consume AI Gateway credits.
2. **SSRF & Redirect Chaining**: User-supplied recipe URLs and scraped image URLs could target loopback, RFC 1918 private networks, link-local cloud metadata (`169.254.169.254`), IPv6/IPv4-mapped addresses, or redirect via HTTP `302` to internal hosts.
3. **Cross-Origin Misconfiguration**: Requests originate from both `https://ulubione-przepisy-kasi.vercel.app` and the GitHub Pages mirror `https://phxphoenix.github.io`, requiring strict origin validation.
4. **Partial Writes Breaking CI**: `tests/unit/recipeSchema.test.ts` fails if `src/content/recipes/<slug>.json` references a local `/images/recipes/...` asset not present in the same commit, and Vercel CDN does not serve newly committed images until redeploy finishes.
5. **Secret & Content Leakage**: Tokens, API keys, and raw pasted recipe text must never appear in logs or error payloads.

## Decision
1. **Fail-Fast Bearer Authentication & Authorization (Zero Work Before Auth)**:
   - Execute `authorizeRequest(request)` before any body parsing beyond header check, outbound scraping, AI invocation, or GitHub write.
   - Require `Authorization: Bearer <token>` (reject missing/malformed tokens with `401 UNAUTHORIZED`).
   - **Path A (Shared API Secret)**: If `RECIPE_API_KEY` is configured, compare SHA-256 digests of the presented token and `RECIPE_API_KEY` using `crypto.timingSafeEqual` (eliminating length-based timing side channels).
   - **Path B (Existing GitHub PAT Compatibility)**: Call `GET https://api.github.com/user` (`5s` timeout):
     - If `401` -> reject `401 UNAUTHORIZED`.
     - Authorize if `user.login` (case-insensitive) is in `ALLOWED_GITHUB_USERS` (default: `phxphoenix`).
     - Otherwise call `GET https://api.github.com/repos/phxphoenix/Ulubione-przepisy-Kasi` (`5s` timeout) with caller's PAT and authorize only if `permissions.push === true || permissions.admin === true`.
     - Otherwise reject `403 FORBIDDEN`.
2. **Strict CORS Allowlist**:
   - Allow `https://ulubione-przepisy-kasi.vercel.app`, `https://phxphoenix.github.io`, additional origins configured via `ALLOWED_ORIGINS` (comma-separated, never `*`), and dev loopback origins matching `^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$`.
   - Always emit `Vary: Origin`. Never reflect untrusted origins or emit `*`.
3. **DNS-Resolved SSRF Guard & Streaming Byte-Capped `safeFetch`**:
   - Allow only `http:` and `https:` protocols without embedded userinfo credentials.
   - Reject `localhost`, `*.local`, `*.localhost`, `*.internal`, empty/dotless hostnames, and literal private/reserved IPv4/IPv6 addresses.
   - Resolve DNS (`dns.lookup(hostname, { all: true, verbatim: true })`, injectable for tests) and validate **every** returned IPv4/IPv6 address (including unwrapped `::ffff:a.b.c.d` IPv4-mapped IPv6 and `64:ff9b::/96` NAT64 addresses) against blocked ranges: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `ff00::/8`, `2001:db8::/32`.
   - Fetch with `redirect: 'manual'`, re-validating every `Location` hop (max 5 redirects), enforcing `AbortSignal.timeout`, and reading response streams with a hard byte ceiling (`2 MB` HTML, `5 MB` images) regardless of `Content-Length`.
   - Enforce `64 KB` max JSON request body on `POST /api/add-recipe` (`413 PAYLOAD_TOO_LARGE`).
4. **Unique Slug & Atomic GitHub Commit Strategy**:
   - Check existing filenames in `src/content/recipes/` on `main` (with unauthenticated read fallback if caller PAT lacks `Contents: Read`, matching `githubClient.ts`), sanitize Polish diacritics into `^[a-z0-9]+(?:-[a-z0-9]+)*$` (max 80 chars), and append `-2`, `-3`, ... on collision.
   - Persist using server-side `GITHUB_TOKEN` when configured; otherwise fall back to the caller's verified GitHub PAT (if authorized via `RECIPE_API_KEY` with no `GITHUB_TOKEN`, return `503 GITHUB_NOT_CONFIGURED`).
   - **JSON + binary image(s)**: Execute a **single atomic commit** via GitHub Git Data API (`GET ref` -> `GET commit` -> parallel `POST blobs` -> `POST tree` -> `POST commit` -> `PATCH ref` with `force: false`, retrying once on `422` non-fast-forward conflict).
   - **JSON only**: Execute a single `PUT /contents/src/content/recipes/<slug>.json`.
   - **Instant Preview URL Rewrite**: Keep canonical `/images/recipes/<filename>` paths in committed `recipe` JSON; return a separate `previewRecipe` clone rewriting local `/images/recipes/<filename>` paths to `https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/<commitSha>/public/images/recipes/<filename>` so `AddRecipeModal.tsx` renders photos immediately.
5. **Structured Logging Redaction**: Emit JSON logs with `requestId`, timing breakdown, strategy, provider, model, and `commitSha`; strictly omit headers, tokens, API keys, and raw pasted recipe bodies.

## Alternatives Considered
1. **Require a brand-new `RECIPE_API_KEY` on all devices (dropping GitHub PAT support)**:
   - *Pros*: Simpler auth code with zero GitHub `/user` call.
   - *Cons*: Violates the Zero Re-Pairing Friction invariant — Kasia's already-paired iPhone Magic Link would break immediately. Rejected; `RECIPE_API_KEY` is supported optionally alongside GitHub PAT verification.
2. **Multiple sequential Contents API `PUT` commits for image(s) + JSON**:
   - *Pros*: Slightly simpler REST code.
   - *Cons*: Non-atomic — triggers duplicate Vercel/GitHub Pages deploys and risks committing JSON referencing a missing image if the second call fails. Rejected in favor of Git Data API atomic commits when images are present.
3. **Host-string-only SSRF check (no DNS lookup)**:
   - *Pros*: Slightly faster (~10 ms saved).
   - *Cons*: Trivially bypassed via DNS names resolving to `127.0.0.1` or `169.254.169.254`. Rejected.

## Consequences
- **Positive**: Closes arbitrary-PAT abuse while preserving zero-friction Magic Link UX; eliminates SSRF via IP literals, DNS names, IPv6-mapped IPv4, and redirect hops; guarantees CI asset integrity with atomic Git Data commits and instant image preview before redeploy.
- **Trade-offs & Risks**:
  - Adds ~150 ms for GitHub `/user` verification on PAT-authenticated requests.
  - Residual DNS-rebinding window exists between pre-flight `dns.lookup` and Node's internal `fetch` connection (standard serverless trade-off; mitigated further by manual redirect validation, strict protocol allowlist, and short timeouts).
  - Concurrent non-atomic rate limiting is out of scope for this owner-authenticated endpoint (can be layered via Vercel WAF or Upstash later).
- **Compliance / Guardrails**: Dedicated negative unit tests cover unauthenticated (`401`), unauthorized third-party PAT (`403`), SSRF literals/DNS/redirect hops (`400 BLOCKED_URL`), untrusted CORS origins, path-traversal slugs, and Git Data API single-commit atomicity.
