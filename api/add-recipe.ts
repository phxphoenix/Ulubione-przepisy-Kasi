import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { callAiWithCascade, hasAnyAiProviderConfigured } from '../src/server/aiCascade.js';
import { LIMITS, TIMEOUTS } from '../src/server/constants.js';
import { commitRecipeAtomically, fetchExistingRecipeFiles } from '../src/server/githubWriter.js';
import { isEphemeralImageUrl, resolveRecipeImages } from '../src/server/images.js';
import { logError, logInfo } from '../src/server/logger.js';
import {
  generateUniqueSlug,
  normalizeRecipeDraft,
  rewritePreviewRecipeImages,
} from '../src/server/normalizer.js';
import { addRecipeRequestSchema, serverRecipeSchema } from '../src/server/recipeSchema.js';
import { pruneJsonLdForPrompt, scrapeRecipePage } from '../src/server/scraper.js';
import {
  authorizeRequest,
  buildCorsHeaders,
  readJsonBodyWithLimit,
  validatePublicHttpUrl,
} from '../src/server/security.js';
import {
  PipelineError,
  type DnsLookupFn,
  type FetchFn,
  type ScrapedPageData,
} from '../src/server/types.js';
import type {
  AddRecipeApiErrorResponse,
  AddRecipeApiSuccessResponse,
  AddRecipeMode,
  ScrapeStrategy,
} from '../src/types/addRecipeApi.js';
import type { Recipe } from '../src/types/recipe.js';
import { cleanRecipeUrl } from '../src/utils/urlCleaner.js';

export interface AddRecipeHandlerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
  now?: () => number;
  generateRequestId?: () => string;
}

function jsonResponse(
  payload: AddRecipeApiSuccessResponse | AddRecipeApiErrorResponse,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'własny przepis';
  }
}

function isLocalOrInternalHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    let hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      hostname = hostname.slice(1, -1);
    }
    if (!hostname) {
      return false;
    }
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.home.arpa') ||
      isIP(hostname) !== 0
    ) {
      return true;
    }
    return !hostname.includes('.') && !parsed.hostname.startsWith('.') && !parsed.hostname.endsWith('.');
  } catch {
    return false;
  }
}

async function cleanAndValidateRecipeUrl(
  rawUrl: string,
  dnsLookup?: DnsLookupFn
): Promise<string> {
  const cleanResult = cleanRecipeUrl(rawUrl);

  if (!cleanResult.valid || !cleanResult.normalizedUrl) {
    if (cleanResult.reason === 'UNSUPPORTED_PROTOCOL') {
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Dozwolone są wyłącznie publiczne adresy HTTP oraz HTTPS.',
      });
    }

    if (cleanResult.reason === 'INVALID_HOST' && isLocalOrInternalHost(rawUrl)) {
      await validatePublicHttpUrl(rawUrl.trim(), { dnsLookup });
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Adresy lokalne i wewnętrzne są zablokowane ze względów bezpieczeństwa.',
      });
    }

    throw new PipelineError({
      status: 400,
      code: 'INVALID_URL',
      message: cleanResult.error ?? 'Nieprawidłowy format adresu URL.',
    });
  }

  await validatePublicHttpUrl(cleanResult.normalizedUrl, { dnsLookup });
  return cleanResult.normalizedUrl;
}

function pruneJsonLdSafe(
  rawJsonLd: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!rawJsonLd) {
    return null;
  }
  try {
    const prunedText = pruneJsonLdForPrompt(rawJsonLd, LIMITS.maxJsonLdPromptChars);
    const parsed = JSON.parse(prunedText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to unpruned object; aiCascade caps serialized length safely
  }
  return rawJsonLd;
}

export function createAddRecipeHandler(deps: AddRecipeHandlerDeps = {}) {
  async function handleOptions(request: Request): Promise<Response> {
    const env = deps.env ?? process.env;
    const corsHeaders = buildCorsHeaders(request.headers.get('origin'), env);
    return new Response(null, {
      status: 204,
      headers: corsHeaders,
    });
  }

  async function handlePost(request: Request): Promise<Response> {
    const env = deps.env ?? process.env;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const dnsLookup = deps.dnsLookup;
    const now = deps.now ?? (() => Date.now());
    const generateRequestId = deps.generateRequestId ?? randomUUID;

    const startMs = now();
    const requestId = generateRequestId();
    const deadlineMs = startMs + TIMEOUTS.pipelineBudgetMs;
    const corsHeaders = buildCorsHeaders(request.headers.get('origin'), env);
    const timingsMs: Record<string, number> = {};

    let mode: AddRecipeMode | undefined;
    let sourceDomain: string | undefined;
    let scrapeStrategy: ScrapeStrategy | undefined;

    try {
      // 1. Fail-fast AuthZ BEFORE reading body, scraping, AI, or GitHub writes
      const authStart = now();
      const auth = await authorizeRequest(request, { env, fetchImpl });
      timingsMs.auth = Math.max(0, now() - authStart);

      if (!auth.authorized) {
        logError('add_recipe_auth_failed', {
          requestId,
          status: auth.status,
          code: auth.code,
          durationMs: Math.max(0, now() - startMs),
        });
        return jsonResponse(
          {
            code: auth.code,
            message: auth.message,
          },
          auth.status,
          corsHeaders
        );
      }

      // 2. Body size cap (64 KB -> 413) & strict request schema validation
      const rawBody = await readJsonBodyWithLimit(request, LIMITS.maxRequestBodyBytes);
      const parsedReqResult = addRecipeRequestSchema.safeParse(rawBody);
      if (!parsedReqResult.success) {
        throw new PipelineError({
          status: 400,
          code: 'INVALID_REQUEST',
          message:
            'Nieprawidłowe dane żądania. Wymagany format { mode: "url", url } lub { mode: "text", recipeText }.',
        });
      }

      const parsedRequest = parsedReqResult.data;
      mode = parsedRequest.mode;

      let cleanedUrl: string | undefined;
      let trimmedRecipeText: string | undefined;
      let cleanedOptionalSourceUrl: string | undefined;

      if (parsedRequest.mode === 'url') {
        cleanedUrl = await cleanAndValidateRecipeUrl(parsedRequest.url, dnsLookup);
        sourceDomain = extractDomain(cleanedUrl);
      } else {
        trimmedRecipeText = parsedRequest.recipeText.trim();
        if (
          trimmedRecipeText.length < LIMITS.minRecipeTextChars ||
          trimmedRecipeText.length > LIMITS.maxRecipeTextChars
        ) {
          throw new PipelineError({
            status: 400,
            code: 'INVALID_TEXT',
            message: `Tekst przepisu musi mieć od ${LIMITS.minRecipeTextChars} do ${LIMITS.maxRecipeTextChars} znaków.`,
          });
        }

        const rawOptionalSourceUrl = parsedRequest.sourceUrl?.trim();
        if (rawOptionalSourceUrl) {
          cleanedOptionalSourceUrl = await cleanAndValidateRecipeUrl(
            rawOptionalSourceUrl,
            dnsLookup
          );
          sourceDomain = extractDomain(cleanedOptionalSourceUrl);
        } else {
          sourceDomain = 'własny przepis';
        }
      }

      // 3. Config pre-flight (fail fast before scraping / AI)
      if (!hasAnyAiProviderConfigured(env)) {
        throw new PipelineError({
          status: 503,
          code: 'AI_NOT_CONFIGURED',
          message:
            'Brak skonfigurowanego dostawcy AI na serwerze. Skonfiguruj AI_GATEWAY_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY lub GEMINI_API_KEY.',
          retryable: false,
        });
      }

      const writeToken = env.GITHUB_TOKEN?.trim() || auth.callerGithubPat?.trim() || '';
      if (!writeToken) {
        throw new PipelineError({
          status: 503,
          code: 'GITHUB_NOT_CONFIGURED',
          message: 'Brak skonfigurowanego tokenu GitHub (GITHUB_TOKEN) do zapisu przepisu.',
          retryable: false,
        });
      }

      // 4. Scraping (URL mode only)
      let scraped: ScrapedPageData | undefined;
      if (parsedRequest.mode === 'url' && cleanedUrl) {
        const scrapeStart = now();
        scraped = await scrapeRecipePage(cleanedUrl, {
          fetchImpl,
          dnsLookup,
          env,
        });
        timingsMs.scrape = Math.max(0, now() - scrapeStart);
        scrapeStrategy = scraped.strategy;
        sourceDomain = scraped.sourceDomain;
      } else {
        scrapeStrategy = 'paste_text';
      }

      // 5. AI Cascade with reserved post-AI budget (8s for images + GitHub commit)
      const aiStart = now();
      const aiDeadlineMs = deadlineMs - TIMEOUTS.postAiReserveMs;
      const aiResult = await callAiWithCascade(
        parsedRequest.mode === 'url' && scraped
          ? {
              mode: 'url',
              sourceUrl: scraped.sourceUrl,
              sourceDomain: scraped.sourceDomain,
              title: scraped.title,
              description: scraped.description,
              jsonLdRecipe: pruneJsonLdSafe(scraped.jsonLdRecipe),
              articleText: scraped.articleText,
              imageCandidates: scraped.imageCandidates,
              videoCandidates: scraped.videoCandidates,
            }
          : {
              mode: 'text',
              ...(cleanedOptionalSourceUrl
                ? {
                    sourceUrl: cleanedOptionalSourceUrl,
                    sourceDomain: extractDomain(cleanedOptionalSourceUrl),
                  }
                : {}),
              recipeText: trimmedRecipeText ?? '',
              imageCandidates: [],
              videoCandidates: [],
            },
        {
          env,
          fetchImpl,
          deadlineMs: aiDeadlineMs,
          now,
        }
      );
      timingsMs.ai = Math.max(0, now() - aiStart);

      // 6. Existing recipes lookup & collision-free unique slug
      const slugStart = now();
      const existingFiles = await fetchExistingRecipeFiles({
        token: writeToken,
        fetchImpl,
      });
      const uniqueSlug = generateUniqueSlug(aiResult.draft.title, existingFiles);
      timingsMs.slug = Math.max(0, now() - slugStart);

      // 7. Normalize draft with strict scraped media allowlist
      const normalized = normalizeRecipeDraft(aiResult.draft, {
        mode: parsedRequest.mode,
        slug: uniqueSlug,
        sourceUrl:
          parsedRequest.mode === 'url' ? scraped?.sourceUrl : cleanedOptionalSourceUrl,
        sourceDomain:
          parsedRequest.mode === 'url'
            ? scraped?.sourceDomain
            : cleanedOptionalSourceUrl
              ? extractDomain(cleanedOptionalSourceUrl)
              : undefined,
        allowedImageUrls:
          parsedRequest.mode === 'url'
            ? (scraped?.imageCandidates ?? []).map((c) => c.url)
            : [],
        allowedVideoCandidates:
          parsedRequest.mode === 'url' ? (scraped?.videoCandidates ?? []) : [],
        ensureFallbackImage: false,
      });

      // 8. Parallel image verification, ephemeral CDN persistence & fallback search
      const imagesStart = now();
      const resolvedImages = await resolveRecipeImages(
        {
          slug: uniqueSlug,
          title: normalized.recipe.title,
          selectedImages: normalized.recipe.images,
          scrapedCandidates: parsedRequest.mode === 'url' ? (scraped?.imageCandidates ?? []) : [],
          steps: normalized.recipe.steps,
          imageSearchQueries: normalized.imageSearchQueries,
          referer: scraped?.finalUrl ?? scraped?.sourceUrl,
        },
        {
          fetchImpl,
          dnsLookup,
        }
      );
      timingsMs.images = Math.max(0, now() - imagesStart);

      const finalizedSteps = normalized.recipe.steps.map((step) => {
        if (!step.imageUrl) {
          return step;
        }
        const rewritten = resolvedImages.stepImageRewrites[step.imageUrl];
        if (rewritten) {
          return { ...step, imageUrl: rewritten };
        }
        if (isEphemeralImageUrl(step.imageUrl)) {
          const { imageUrl: _removed, ...rest } = step;
          return rest;
        }
        return step;
      });

      const candidateFinalRecipe = {
        ...normalized.recipe,
        id: uniqueSlug,
        slug: uniqueSlug,
        images: resolvedImages.images,
        steps: finalizedSteps,
      };

      const validatedFinal = serverRecipeSchema.safeParse(candidateFinalRecipe);
      if (!validatedFinal.success) {
        throw new PipelineError({
          status: 502,
          code: 'AI_PROVIDER_FAILED',
          message: 'Wygenerowany przepis nie przeszedł walidacji schematu.',
          retryable: true,
        });
      }

      const finalRecipe: Recipe = {
        ...validatedFinal.data,
        id: uniqueSlug,
      };

      // 9. Atomic GitHub commit & previewRecipe image URL rewrite
      const commitStart = now();
      const commitResult = await commitRecipeAtomically({
        recipe: finalRecipe,
        persistedImages: resolvedImages.persistedAssets,
        token: writeToken,
        fetchImpl,
      });
      timingsMs.github = Math.max(0, now() - commitStart);

      const previewRecipe = rewritePreviewRecipeImages(finalRecipe, commitResult.commitSha);
      const durationMs = Math.max(0, now() - startMs);

      logInfo('add_recipe_completed', {
        requestId,
        authMethod: auth.method,
        mode: parsedRequest.mode,
        sourceDomain: finalRecipe.sourceDomain,
        scrapeStrategy,
        aiProvider: aiResult.provider,
        aiModel: aiResult.model,
        slug: finalRecipe.slug,
        imagesPersistedCount: resolvedImages.persistedAssets.length,
        fallbackImageUsed: resolvedImages.fallbackImageUsed,
        commitSha: commitResult.commitSha,
        durationMs,
        timingsMs,
      });

      const successPayload: AddRecipeApiSuccessResponse = {
        recipe: finalRecipe,
        previewRecipe,
        commitSha: commitResult.commitSha,
        provider: aiResult.provider,
        model: aiResult.model,
        scrapeStrategy,
        durationMs,
        imagesPersistedCount: resolvedImages.persistedAssets.length,
        fallbackImageUsed: resolvedImages.fallbackImageUsed,
      };

      return jsonResponse(successPayload, 201, corsHeaders);
    } catch (err) {
      const durationMs = Math.max(0, now() - startMs);

      if (err instanceof PipelineError) {
        const effectiveStrategy =
          err.code === 'SCRAPE_BLOCKED' ? 'blocked' : scrapeStrategy;

        logError('add_recipe_failed', {
          requestId,
          status: err.status,
          code: err.code,
          ...(mode ? { mode } : {}),
          ...(sourceDomain ? { sourceDomain } : {}),
          ...(effectiveStrategy ? { scrapeStrategy: effectiveStrategy } : {}),
          durationMs,
          timingsMs,
        });

        const errorPayload: AddRecipeApiErrorResponse = {
          code: err.code,
          message: err.message,
          ...(err.sourceUrl ? { sourceUrl: err.sourceUrl } : {}),
          ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
          ...(err.details ? { details: err.details } : {}),
          ...(err.recipe ? { recipe: err.recipe } : {}),
        };

        return jsonResponse(errorPayload, err.status, corsHeaders);
      }

      logError('add_recipe_unexpected_error', {
        requestId,
        errorName: err instanceof Error ? err.name : 'UnknownError',
        ...(mode ? { mode } : {}),
        ...(sourceDomain ? { sourceDomain } : {}),
        durationMs,
        timingsMs,
      });

      return jsonResponse(
        {
          code: 'UNKNOWN',
          message: 'Wystąpił nieoczekiwany błąd serwera podczas przetwarzania przepisu.',
          retryable: true,
        },
        500,
        corsHeaders
      );
    }
  }

  return {
    OPTIONS: handleOptions,
    POST: handlePost,
  };
}

const defaultHandler = createAddRecipeHandler();

export async function OPTIONS(request: Request): Promise<Response> {
  return defaultHandler.OPTIONS(request);
}

export async function POST(request: Request): Promise<Response> {
  return defaultHandler.POST(request);
}
