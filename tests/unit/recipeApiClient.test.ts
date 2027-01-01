import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Recipe } from '../../src/types/recipe';
import type { AddRecipeApiSuccessResponse } from '../../src/types/addRecipeApi';
import {
  isFallbackEligibleApiError,
  RecipeApiError,
  resolveAddRecipeApiUrl,
  submitRecipeToApi,
  VERCEL_PRODUCTION_ORIGIN,
} from '../../src/utils/recipeApiClient';

const SAMPLE_RECIPE: Recipe = {
  id: 'zurek-staropolski',
  slug: 'zurek-staropolski',
  title: 'Żurek staropolski',
  summary: 'Klasyczny żurek na domowym zakwasie żytnim.',
  category: 'Zupy',
  tags: ['wielkanoc', 'zupa'],
  totalTimeMinutes: 55,
  servings: 4,
  difficulty: 'Średni',
  images: [{ url: 'https://example.com/zurek.jpg', isMain: true }],
  videos: [],
  ingredientGroups: [
    {
      items: [{ name: 'Zakwas żytni', amount: 500, unit: 'ml' }],
    },
  ],
  steps: [{ stepNumber: 1, instruction: 'Zagotuj bulion i wlej zakwas.' }],
  chefTips: [],
  sourceUrl: 'https://example.com/zurek',
  sourceDomain: 'example.com',
  originalLanguage: 'pl',
  createdAt: '2027-01-01T12:00:00.000Z',
};

describe('recipeApiClient', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('resolveAddRecipeApiUrl', () => {
    it('returns same-origin /api/add-recipe on Vercel and localhost', () => {
      expect(
        resolveAddRecipeApiUrl({ hostname: 'ulubione-przepisy-kasi.vercel.app' })
      ).toBe('/api/add-recipe');
      expect(resolveAddRecipeApiUrl({ hostname: 'localhost' })).toBe(
        '/api/add-recipe'
      );
    });

    it('targets Vercel production origin when running on GitHub Pages (phxphoenix.github.io)', () => {
      expect(VERCEL_PRODUCTION_ORIGIN).toBe(
        'https://ulubione-przepisy-kasi.vercel.app'
      );
      expect(
        resolveAddRecipeApiUrl({ hostname: 'phxphoenix.github.io' })
      ).toBe('https://ulubione-przepisy-kasi.vercel.app/api/add-recipe');
    });

    it('uses PUBLIC_RECIPE_API_URL override when set', () => {
      vi.stubEnv('PUBLIC_RECIPE_API_URL', 'https://preview.example.com/api/add-recipe');
      expect(resolveAddRecipeApiUrl({ hostname: 'phxphoenix.github.io' })).toBe(
        'https://preview.example.com/api/add-recipe'
      );
    });
  });

  describe('isFallbackEligibleApiError', () => {
    it('returns true for outage, quota, timeout, provider, and config errors', () => {
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Brak sieci', { code: 'NETWORK' })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Timeout', { code: 'TIMEOUT' })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('AI failed', { code: 'AI_PROVIDER_FAILED', status: 502 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('No AI', { code: 'AI_NOT_CONFIGURED', status: 503 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('No GH', { code: 'GITHUB_NOT_CONFIGURED', status: 503 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Quota', { code: 'UNKNOWN', status: 402 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Bad gateway', { code: 'UNKNOWN', status: 502 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Unavailable', { code: 'UNKNOWN', status: 503 })
        )
      ).toBe(true);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Gateway timeout', { code: 'UNKNOWN', status: 504 })
        )
      ).toBe(true);
    });

    it('returns false for auth, validation, scrape-blocked, and non-RecipeApiError errors', () => {
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Blocked', { code: 'SCRAPE_BLOCKED', status: 422 })
        )
      ).toBe(false);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Unauthorized', { code: 'UNAUTHORIZED', status: 401 })
        )
      ).toBe(false);
      expect(
        isFallbackEligibleApiError(
          new RecipeApiError('Invalid', { code: 'INVALID_URL', status: 400 })
        )
      ).toBe(false);
      expect(isFallbackEligibleApiError(new Error('Generic'))).toBe(false);
      expect(isFallbackEligibleApiError(null)).toBe(false);
    });
  });

  describe('submitRecipeToApi', () => {
    it('throws UNAUTHORIZED without calling fetch when token is empty', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        submitRecipeToApi({ mode: 'url', url: 'https://example.com/zurek' }, '   ')
      ).rejects.toMatchObject({
        name: 'RecipeApiError',
        code: 'UNAUTHORIZED',
        status: 401,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends Bearer authorization and returns 201 AddRecipeApiSuccessResponse', async () => {
      const payload: AddRecipeApiSuccessResponse = {
        recipe: SAMPLE_RECIPE,
        previewRecipe: SAMPLE_RECIPE,
        commitSha: 'abc1234',
        provider: 'vercel-ai-gateway',
        model: 'google/gemini-2.5-flash',
        scrapeStrategy: 'direct_jsonld',
        durationMs: 4200,
        imagesPersistedCount: 0,
        fallbackImageUsed: false,
      };

      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(payload), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      const result = await submitRecipeToApi(
        { mode: 'url', url: 'https://example.com/zurek' },
        'pat_test_token'
      );

      expect(result).toEqual(payload);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe('/api/add-recipe');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({
        'Content-Type': 'application/json',
        Authorization: 'Bearer pat_test_token',
      });
      expect(init.body).toBe(
        JSON.stringify({ mode: 'url', url: 'https://example.com/zurek' })
      );
    });

    it('maps 422 SCRAPE_BLOCKED preserving sourceUrl and marks non-fallback-eligible', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'SCRAPE_BLOCKED',
            message: 'Strona blokuje automatyczne pobieranie (Cloudflare).',
            sourceUrl: 'https://blocked.example.com/cake',
            retryable: false,
          }),
          {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          }
        )
      );
      vi.stubGlobal('fetch', fetchMock);

      try {
        await submitRecipeToApi(
          { mode: 'url', url: 'https://blocked.example.com/cake' },
          'pat_test'
        );
        expect.unreachable('Expected submitRecipeToApi to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(RecipeApiError);
        const apiErr = err as RecipeApiError;
        expect(apiErr.code).toBe('SCRAPE_BLOCKED');
        expect(apiErr.status).toBe(422);
        expect(apiErr.sourceUrl).toBe('https://blocked.example.com/cake');
        expect(apiErr.message).toContain('Cloudflare');
        expect(isFallbackEligibleApiError(apiErr)).toBe(false);
      }
    });

    it('maps 402, 502, 503 responses to fallback-eligible RecipeApiError', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'AI_PROVIDER_FAILED',
            message: 'Wszystkie modele AI zawiodły.',
            retryable: true,
          }),
          { status: 502 }
        )
      );
      await expect(
        submitRecipeToApi({ mode: 'url', url: 'https://example.com/r' }, 'pat')
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RecipeApiError &&
          err.status === 502 &&
          err.code === 'AI_PROVIDER_FAILED' &&
          isFallbackEligibleApiError(err)
      );

      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'AI_NOT_CONFIGURED',
            message: 'Brak kluczy AI na serwerze.',
          }),
          { status: 503 }
        )
      );
      await expect(
        submitRecipeToApi({ mode: 'url', url: 'https://example.com/r' }, 'pat')
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RecipeApiError &&
          err.status === 503 &&
          err.code === 'AI_NOT_CONFIGURED' &&
          isFallbackEligibleApiError(err)
      );

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Payment Required' }), {
          status: 402,
        })
      );
      await expect(
        submitRecipeToApi({ mode: 'url', url: 'https://example.com/r' }, 'pat')
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RecipeApiError &&
          err.status === 402 &&
          isFallbackEligibleApiError(err)
      );
    });

    it('aborts and throws fallback-eligible TIMEOUT error when exceeding timeoutMs', async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const abortErr = new DOMException('Aborted', 'AbortError');
              reject(abortErr);
            });
          })
      );
      vi.stubGlobal('fetch', fetchMock);

      const promise = submitRecipeToApi(
        { mode: 'url', url: 'https://slow.example.com/r' },
        'pat',
        500
      );
      const assertion = expect(promise).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RecipeApiError &&
          err.code === 'TIMEOUT' &&
          isFallbackEligibleApiError(err)
      );

      await vi.advanceTimersByTimeAsync(600);
      await assertion;
    });

    it('throws fallback-eligible NETWORK error when fetch rejects', async () => {
      const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        submitRecipeToApi({ mode: 'url', url: 'https://example.com/r' }, 'pat')
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RecipeApiError &&
          err.code === 'NETWORK' &&
          isFallbackEligibleApiError(err)
      );
    });
  });
});
