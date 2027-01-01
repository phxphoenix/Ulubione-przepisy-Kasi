// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  commitRecipeAtomically,
  fetchExistingRecipeFiles,
} from '../../src/server/githubWriter';
import {
  generateUniqueSlug,
  rewritePreviewRecipeImages,
} from '../../src/server/normalizer';
import { PipelineError, type FetchFn, type PersistedImageAsset } from '../../src/server/types';
import type { Recipe } from '../../src/types/recipe';

function createSampleRecipe(overrides: Partial<Recipe> = {}): Recipe {
  return {
    id: 'zurek-staropolski',
    slug: 'zurek-staropolski',
    title: 'Żurek staropolski',
    summary: 'Klasyczny żurek na zakwasie.',
    category: 'Zupy',
    tags: ['żurek', 'zupa'],
    prepTimeMinutes: 15,
    cookTimeMinutes: 45,
    totalTimeMinutes: 60,
    servings: 4,
    difficulty: 'Średni',
    images: [
      {
        url: 'https://cdn.example.com/zurek.jpg',
        caption: 'Żurek',
        isMain: true,
      },
    ],
    videos: [],
    ingredientGroups: [
      {
        groupName: 'Baza',
        items: [{ name: 'Zakwas', amount: 500, unit: 'ml' }],
      },
    ],
    steps: [{ stepNumber: 1, title: 'Gotuj', instruction: 'Zagotuj wywar i wlej zakwas.' }],
    chefTips: ['Podaj z jajkiem.'],
    sourceUrl: 'https://example.com/zurek',
    sourceDomain: 'example.com',
    originalLanguage: 'pl',
    createdAt: '2027-01-01T12:00:00.000Z',
    ...overrides,
  };
}

describe('unique slug generation & preview image rewrite (src/server/normalizer.ts)', () => {
  it('avoids collisions by appending -2, -3 deterministically (AC-12)', () => {
    expect(generateUniqueSlug('Żurek staropolski', ['barszcz.json'])).toBe('zurek-staropolski');
    expect(
      generateUniqueSlug('Żurek staropolski', ['zurek-staropolski.json', 'barszcz.json'])
    ).toBe('zurek-staropolski-2');
    expect(
      generateUniqueSlug('Żurek staropolski', [
        'zurek-staropolski.json',
        'zurek-staropolski-2.json',
        'zurek-staropolski-3',
      ])
    ).toBe('zurek-staropolski-4');
  });

  it('keeps long slugs within 80 chars even with collision suffix', () => {
    const longTitle = 'Bardzo długi tytuł przepisu '.repeat(10);
    const base = generateUniqueSlug(longTitle, []);
    const second = generateUniqueSlug(longTitle, [`${base}.json`]);
    expect(base.length).toBeLessThanOrEqual(80);
    expect(second.length).toBeLessThanOrEqual(80);
    expect(second.endsWith('-2')).toBe(true);
    expect(second).not.toBe(base);
  });

  it('rewrites local /images/recipes/* paths to raw.githubusercontent.com/<commitSha> without mutating original (AC-5)', () => {
    const recipe = createSampleRecipe({
      images: [
        { url: '/images/recipes/zurek-staropolski-main.jpg', caption: 'Główne', isMain: true },
        { url: 'https://cdn.example.com/extra.jpg', caption: 'Zewnętrzne', isMain: false },
        { url: '/favicon.svg', caption: 'Fallback', isMain: false },
      ],
      steps: [
        {
          stepNumber: 1,
          title: 'Krok 1',
          instruction: 'Dodaj zakwas.',
          imageUrl: '/images/recipes/zurek-staropolski-step-1.webp',
        },
      ],
    });

    const preview = rewritePreviewRecipeImages(recipe, 'abc123def456');

    expect(preview.images[0]?.url).toBe(
      'https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/abc123def456/public/images/recipes/zurek-staropolski-main.jpg'
    );
    expect(preview.images[1]?.url).toBe('https://cdn.example.com/extra.jpg');
    expect(preview.images[2]?.url).toBe('/favicon.svg');
    expect(preview.steps[0]?.imageUrl).toBe(
      'https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/abc123def456/public/images/recipes/zurek-staropolski-step-1.webp'
    );
    // Original recipe untouched
    expect(recipe.images[0]?.url).toBe('/images/recipes/zurek-staropolski-main.jpg');
    expect(recipe.steps[0]?.imageUrl).toBe('/images/recipes/zurek-staropolski-step-1.webp');
  });
});

describe('GitHub atomic writer (src/server/githubWriter.ts)', () => {
  describe('fetchExistingRecipeFiles', () => {
    it('returns json filenames and falls back to unauthenticated read on 403', async () => {
      const authHeadersSeen: Array<string | undefined> = [];
      const fetchMock: FetchFn = vi.fn(async (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        authHeadersSeen.push(headers.Authorization);
        if (headers.Authorization) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response(
          JSON.stringify([
            { name: 'zupa-pomidorowa.json', type: 'file' },
            { name: 'sernik.json', type: 'file' },
            { name: 'README.md', type: 'file' },
          ]),
          { status: 200 }
        );
      });

      const files = await fetchExistingRecipeFiles({
        token: 'limited-pat',
        fetchImpl: fetchMock,
      });

      expect(files).toEqual(['zupa-pomidorowa.json', 'sernik.json']);
      expect(authHeadersSeen).toEqual(['Bearer limited-pat', undefined]);
    });

    it('returns empty array on 404', async () => {
      const fetchMock: FetchFn = vi.fn(async () => new Response('Not Found', { status: 404 }));
      const files = await fetchExistingRecipeFiles({ fetchImpl: fetchMock });
      expect(files).toEqual([]);
    });
  });

  describe('commitRecipeAtomically', () => {
    it('commits JSON-only recipe via GitHub Contents API PUT with UTF-8 base64 content', async () => {
      let capturedUrl = '';
      let capturedMethod = '';
      let capturedBody: Record<string, unknown> = {};

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? 'GET';
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            commit: { sha: 'commit-sha-json-only-123' },
          }),
          { status: 201 }
        );
      });

      const recipe = createSampleRecipe();
      const result = await commitRecipeAtomically({
        recipe,
        persistedImages: [],
        token: 'ghp_write_token',
        fetchImpl: fetchMock,
      });

      expect(result).toEqual({
        commitSha: 'commit-sha-json-only-123',
        recipePath: 'src/content/recipes/zurek-staropolski.json',
        committedImagePaths: [],
      });
      expect(capturedMethod).toBe('PUT');
      expect(capturedUrl).toBe(
        'https://api.github.com/repos/phxphoenix/Ulubione-przepisy-Kasi/contents/src/content/recipes/zurek-staropolski.json'
      );
      expect(capturedBody.branch).toBe('main');
      const decoded = Buffer.from(String(capturedBody.content), 'base64').toString('utf8');
      expect(JSON.parse(decoded)).toEqual(recipe);
    });

    it('commits JSON + binary image(s) in a single atomic commit via Git Data API (AC-5)', async () => {
      const steps: string[] = [];
      let treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = [];
      let patchBody: Record<string, unknown> = {};
      let blobCounter = 0;

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;

        if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
          steps.push('GET_REF');
          return new Response(JSON.stringify({ object: { sha: 'head-sha-1' } }), { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/git/commits/head-sha-1')) {
          steps.push('GET_COMMIT');
          return new Response(JSON.stringify({ tree: { sha: 'base-tree-sha-1' } }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/git/blobs')) {
          steps.push('POST_BLOB');
          blobCounter += 1;
          expect(body?.encoding).toBe('base64');
          return new Response(JSON.stringify({ sha: `blob-sha-${blobCounter}` }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/trees')) {
          steps.push('POST_TREE');
          expect(body?.base_tree).toBe('base-tree-sha-1');
          treeEntries = body?.tree as typeof treeEntries;
          return new Response(JSON.stringify({ sha: 'new-tree-sha-1' }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          steps.push('POST_COMMIT');
          expect(body?.tree).toBe('new-tree-sha-1');
          expect(body?.parents).toEqual(['head-sha-1']);
          return new Response(JSON.stringify({ sha: 'atomic-commit-sha-999' }), { status: 201 });
        }
        if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
          steps.push('PATCH_REF');
          patchBody = body ?? {};
          return new Response(JSON.stringify({ object: { sha: 'atomic-commit-sha-999' } }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      });

      const recipe = createSampleRecipe({
        images: [
          { url: '/images/recipes/zurek-staropolski-main.jpg', caption: 'Żurek', isMain: true },
        ],
      });
      const persistedImages: PersistedImageAsset[] = [
        {
          repoPath: 'public/images/recipes/zurek-staropolski-main.jpg',
          publicUrl: '/images/recipes/zurek-staropolski-main.jpg',
          originalUrl: 'https://scontent.xx.fbcdn.net/photo.jpg?oe=123',
          contentType: 'image/jpeg',
          base64Content: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'),
          sizeBytes: 4,
        },
      ];

      const result = await commitRecipeAtomically({
        recipe,
        persistedImages,
        token: 'ghp_atomic_token',
        fetchImpl: fetchMock,
      });

      expect(result).toEqual({
        commitSha: 'atomic-commit-sha-999',
        recipePath: 'src/content/recipes/zurek-staropolski.json',
        committedImagePaths: ['public/images/recipes/zurek-staropolski-main.jpg'],
      });
      expect(steps).toEqual([
        'GET_REF',
        'GET_COMMIT',
        'POST_BLOB',
        'POST_BLOB',
        'POST_TREE',
        'POST_COMMIT',
        'PATCH_REF',
      ]);
      expect(treeEntries).toHaveLength(2);
      expect(treeEntries.map((t) => t.path)).toEqual([
        'src/content/recipes/zurek-staropolski.json',
        'public/images/recipes/zurek-staropolski-main.jpg',
      ]);
      expect(patchBody).toEqual({ sha: 'atomic-commit-sha-999', force: false });
    });

    it('retries once automatically on 409 non-fast-forward conflict during PATCH ref', async () => {
      let refAttempt = 0;
      let patchAttempt = 0;
      let blobCount = 0;

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
          refAttempt += 1;
          return new Response(JSON.stringify({ object: { sha: `head-sha-${refAttempt}` } }), {
            status: 200,
          });
        }
        if (method === 'GET' && url.includes('/git/commits/head-sha-')) {
          return new Response(JSON.stringify({ tree: { sha: `tree-sha-${refAttempt}` } }), {
            status: 200,
          });
        }
        if (method === 'POST' && url.endsWith('/git/blobs')) {
          blobCount += 1;
          return new Response(JSON.stringify({ sha: `blob-${blobCount}` }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/trees')) {
          return new Response(JSON.stringify({ sha: `new-tree-${refAttempt}` }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          return new Response(JSON.stringify({ sha: `new-commit-${refAttempt}` }), { status: 201 });
        }
        if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
          patchAttempt += 1;
          if (patchAttempt === 1) {
            return new Response(JSON.stringify({ message: 'Update is not a fast forward' }), {
              status: 409,
            });
          }
          return new Response(JSON.stringify({ object: { sha: 'new-commit-2' } }), { status: 200 });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      });

      const persistedImages: PersistedImageAsset[] = [
        {
          repoPath: 'public/images/recipes/zurek-staropolski-main.jpg',
          publicUrl: '/images/recipes/zurek-staropolski-main.jpg',
          originalUrl: 'https://scontent.xx.fbcdn.net/photo.jpg',
          contentType: 'image/jpeg',
          base64Content: 'AQID',
          sizeBytes: 3,
        },
      ];

      const result = await commitRecipeAtomically({
        recipe: createSampleRecipe(),
        persistedImages,
        token: 'ghp_token',
        fetchImpl: fetchMock,
      });

      expect(patchAttempt).toBe(2);
      expect(refAttempt).toBe(2);
      expect(result.commitSha).toBe('new-commit-2');
    });

    it('retries once on 422 non-fast-forward conflict and fails with 502 GITHUB_WRITE_FAILED if retry also conflicts', async () => {
      let patchAttempt = 0;

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
          return new Response(JSON.stringify({ object: { sha: 'head-sha' } }), { status: 200 });
        }
        if (method === 'GET' && url.includes('/git/commits/')) {
          return new Response(JSON.stringify({ tree: { sha: 'tree-sha' } }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/git/blobs')) {
          return new Response(JSON.stringify({ sha: 'blob-sha' }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/trees')) {
          return new Response(JSON.stringify({ sha: 'new-tree-sha' }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          return new Response(JSON.stringify({ sha: 'new-commit-sha' }), { status: 201 });
        }
        if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
          patchAttempt += 1;
          return new Response(JSON.stringify({ message: 'Update is not a fast forward' }), {
            status: 422,
          });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      });

      const persistedImages: PersistedImageAsset[] = [
        {
          repoPath: 'public/images/recipes/zurek-staropolski-main.jpg',
          publicUrl: '/images/recipes/zurek-staropolski-main.jpg',
          originalUrl: 'https://scontent.xx.fbcdn.net/photo.jpg',
          contentType: 'image/jpeg',
          base64Content: 'AQID',
          sizeBytes: 3,
        },
      ];

      await expect(
        commitRecipeAtomically({
          recipe: createSampleRecipe(),
          persistedImages,
          token: 'ghp_token',
          fetchImpl: fetchMock,
        })
      ).rejects.toMatchObject({
        status: 502,
        code: 'GITHUB_WRITE_FAILED',
      });

      expect(patchAttempt).toBe(2);
    });

    it('maps GitHub 403 to PipelineError(403, GITHUB_WRITE_FORBIDDEN) including recipe payload', async () => {
      const fetchMock: FetchFn = vi.fn(
        async () => new Response(JSON.stringify({ message: 'Resource not accessible' }), { status: 403 })
      );

      const recipe = createSampleRecipe();
      let caught: unknown;
      try {
        await commitRecipeAtomically({
          recipe,
          persistedImages: [],
          token: 'ghp_secret_readonly_token',
          fetchImpl: fetchMock,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PipelineError);
      const err = caught as PipelineError;
      expect(err.status).toBe(403);
      expect(err.code).toBe('GITHUB_WRITE_FORBIDDEN');
      expect(err.recipe).toEqual(recipe);
      expect(`${err.message} ${err.details ?? ''}`).not.toContain('ghp_secret_readonly_token');
    });

    it('rejects path-traversal image paths before calling GitHub API', async () => {
      const fetchMock = vi.fn();
      await expect(
        commitRecipeAtomically({
          recipe: createSampleRecipe(),
          persistedImages: [
            {
              repoPath: 'public/images/recipes/../../evil.svg',
              publicUrl: '/images/recipes/evil.svg',
              originalUrl: 'https://example.com/evil.svg',
              contentType: 'image/svg+xml',
              base64Content: 'PHN2Zz48L3N2Zz4=',
              sizeBytes: 11,
            },
          ],
          token: 'ghp_token',
          fetchImpl: fetchMock,
        })
      ).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_REQUEST',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
