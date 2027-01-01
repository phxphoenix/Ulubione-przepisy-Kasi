// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAddRecipeHandler, OPTIONS, POST } from '../../api/add-recipe';
import { serverRecipeSchema } from '../../src/server/recipeSchema';
import type { DnsLookupFn, FetchFn } from '../../src/server/types';
import type {
  AddRecipeApiErrorResponse,
  AddRecipeApiSuccessResponse,
} from '../../src/types/addRecipeApi';

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

function createValidPngBytes(width = 800, height = 600, totalBytes = 6_144): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(Math.max(64, totalBytes)));
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  // "IHDR"
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  // Width (big-endian)
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  // Height (big-endian)
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function createSampleAiDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Żurek staropolski',
    summary: 'Aromatyczny żurek na domowym zakwasie z białą kiełbasą.',
    category: 'Zupy',
    tags: ['żurek', 'zupa', 'wielkanoc'],
    prepTimeMinutes: 15,
    cookTimeMinutes: 45,
    totalTimeMinutes: 60,
    servings: 4,
    difficulty: 'Średni',
    images: [
      {
        url: 'https://cdn.kwestiasmaku.test/zurek.png',
        caption: 'Żurek staropolski w miseczce',
        isMain: true,
      },
    ],
    imageSearchQueries: ['żurek staropolski', 'polish sour rye soup'],
    videos: [],
    ingredientGroups: [
      {
        groupName: 'Baza',
        items: [
          { name: 'Zakwas żytni', amount: 500, unit: 'ml' },
          { name: 'Biała kiełbasa', amount: 400, unit: 'g' },
          { name: 'Sól', amount: null, notes: 'do smaku' },
        ],
      },
    ],
    steps: [
      {
        stepNumber: 1,
        title: 'Wywar',
        instruction: 'Ugotuj wywar z białej kiełbasy i włoszczyzny przez 30 minut.',
      },
      {
        stepNumber: 2,
        title: 'Zakwas',
        instruction: 'Wlej wymieszany zakwas i gotuj jeszcze 10 minut.',
        tip: 'Nie doprowadzaj do gwałtownego wrzenia po dodaniu śmietany.',
      },
    ],
    chefTips: ['Podawaj z jajkiem na twardo i świeżym majerankiem.'],
    originalLanguage: 'pl',
    ...overrides,
  };
}

function jsonLdRecipeHtml(imageUrl = 'https://cdn.kwestiasmaku.test/zurek.png'): string {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: 'Żurek staropolski',
    description: 'Klasyczny żurek na zakwasie.',
    image: [imageUrl],
    recipeIngredient: ['500 ml zakwasu', '400 g białej kiełbasy'],
    recipeInstructions: ['Ugotuj wywar.', 'Wlej zakwas.'],
    review: [{ author: 'Test', reviewBody: 'Świetny przepis '.repeat(200) }],
  };

  return `<!doctype html>
<html lang="pl">
  <head>
    <title>Żurek staropolski</title>
    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
  </head>
  <body>
    <article><h1>Żurek staropolski</h1><p>Tradycyjna polska zupa.</p></article>
  </body>
</html>`;
}

function openAiCompletionResponse(draft: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify(draft),
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

function createPostRequest(
  body: unknown,
  options: {
    token?: string | null;
    origin?: string;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {}
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.origin ? { Origin: options.origin } : {}),
    ...(options.headers ?? {}),
  };
  if (options.token !== null) {
    headers.Authorization = `Bearer ${options.token ?? 'ghp_valid_owner_pat'}`;
  }
  return new Request('https://ulubione-przepisy-kasi.vercel.app/api/add-recipe', {
    method: 'POST',
    headers,
    body: options.rawBody ?? JSON.stringify(body),
  });
}

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AI_GATEWAY_API_KEY: 'gw_test_key',
    OPENROUTER_API_KEY: 'or_test_key',
    GITHUB_TOKEN: 'ghp_server_write_token',
    ALLOWED_GITHUB_USERS: 'phxphoenix',
    ...overrides,
  };
}

describe('POST & OPTIONS /api/add-recipe (api/add-recipe.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports named Web Standard OPTIONS and POST handlers', () => {
    expect(typeof OPTIONS).toBe('function');
    expect(typeof POST).toBe('function');
  });

  describe('AC-10: Strict CORS allowlist & Vary: Origin', () => {
    it('allows https://phxphoenix.github.io and https://ulubione-przepisy-kasi.vercel.app on OPTIONS', async () => {
      const handler = createAddRecipeHandler({ env: baseEnv(), dnsLookup: PUBLIC_DNS });

      const ghPagesRes = await handler.OPTIONS(
        new Request('https://ulubione-przepisy-kasi.vercel.app/api/add-recipe', {
          method: 'OPTIONS',
          headers: { Origin: 'https://phxphoenix.github.io' },
        })
      );
      expect(ghPagesRes.status).toBe(204);
      expect(ghPagesRes.headers.get('access-control-allow-origin')).toBe(
        'https://phxphoenix.github.io'
      );
      expect(ghPagesRes.headers.get('vary')).toBe('Origin');
      expect(ghPagesRes.headers.get('access-control-allow-methods')).toContain('POST');

      const vercelRes = await handler.OPTIONS(
        new Request('https://ulubione-przepisy-kasi.vercel.app/api/add-recipe', {
          method: 'OPTIONS',
          headers: { Origin: 'https://ulubione-przepisy-kasi.vercel.app' },
        })
      );
      expect(vercelRes.status).toBe(204);
      expect(vercelRes.headers.get('access-control-allow-origin')).toBe(
        'https://ulubione-przepisy-kasi.vercel.app'
      );
      expect(vercelRes.headers.get('vary')).toBe('Origin');
    });

    it('omits Access-Control-Allow-Origin for untrusted origin on OPTIONS and POST while emitting Vary: Origin', async () => {
      const fetchMock = vi.fn();
      const handler = createAddRecipeHandler({
        env: baseEnv(),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const optRes = await handler.OPTIONS(
        new Request('https://ulubione-przepisy-kasi.vercel.app/api/add-recipe', {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        })
      );
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(optRes.headers.get('vary')).toBe('Origin');

      const postRes = await handler.POST(
        createPostRequest({ mode: 'url', url: 'https://example.com/a' }, {
          token: null,
          origin: 'https://evil.example',
        })
      );
      expect(postRes.status).toBe(401);
      expect(postRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(postRes.headers.get('vary')).toBe('Origin');
      expect(postRes.headers.get('cache-control')).toBe('no-store');
    });
  });

  describe('AC-8: Fail-fast AuthZ before scraping, AI, or GitHub writes', () => {
    it('rejects missing Authorization header with 401 UNAUTHORIZED and makes zero outbound calls', async () => {
      const fetchMock = vi.fn();
      const handler = createAddRecipeHandler({
        env: baseEnv(),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest({ mode: 'url', url: 'https://example.com/zurek' }, { token: null })
      );
      expect(res.status).toBe(401);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('UNAUTHORIZED');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects invalid GitHub PAT with 401 UNAUTHORIZED and performs zero scrape/AI/write calls', async () => {
      const calledUrls: string[] = [];
      const fetchMock: FetchFn = vi.fn(async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
        }
        throw new Error(`Unexpected outbound call after 401: ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv(),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://example.com/zurek' },
          { token: 'ghp_invalid_token_123' }
        )
      );

      expect(res.status).toBe(401);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('UNAUTHORIZED');
      expect(calledUrls).toEqual(['https://api.github.com/user']);
    });

    it('rejects unauthorized third-party GitHub PAT with 403 FORBIDDEN and performs zero scrape/AI/write calls', async () => {
      const calledUrls: string[] = [];
      const fetchMock: FetchFn = vi.fn(async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ login: 'random-stranger' }), { status: 200 });
        }
        if (url === 'https://api.github.com/repos/phxphoenix/Ulubione-przepisy-Kasi') {
          return new Response(
            JSON.stringify({ permissions: { pull: true, push: false, admin: false } }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected outbound call after 403: ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv(),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://example.com/zurek' },
          { token: 'ghp_third_party_pat' }
        )
      );

      expect(res.status).toBe(403);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('FORBIDDEN');
      expect(calledUrls).toEqual([
        'https://api.github.com/user',
        'https://api.github.com/repos/phxphoenix/Ulubione-przepisy-Kasi',
      ]);
    });
  });

  describe('Payload limits, validation & AC-2 URL cleaning', () => {
    it('rejects request body exceeding 64 KB with 413 PAYLOAD_TOO_LARGE', async () => {
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: vi.fn(),
        dnsLookup: PUBLIC_DNS,
      });

      const hugeText = 'a'.repeat(70 * 1024);
      const res = await handler.POST(
        createPostRequest({ mode: 'text', recipeText: hugeText }, { token: 'secret-key' })
      );

      expect(res.status).toBe(413);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('rejects distinct concatenated URLs with 400 INVALID_URL and zero scrape/AI calls (AC-2)', async () => {
      const fetchMock = vi.fn();
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          {
            mode: 'url',
            url: 'https://kwestiasmaku.com/zurekhttps://aniagotuje.pl/barszcz',
          },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('INVALID_URL');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('strips tracking params (fbclid/utm_*) and collapses identical duplicate URLs before scraping (AC-2)', async () => {
      const scrapedUrls: string[] = [];
      const pngBytes = createValidPngBytes();

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url.startsWith('https://blog.example.com/przepis')) {
          scrapedUrls.push(url);
          return new Response(jsonLdRecipeHtml(), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(createSampleAiDraft());
        }
        if (url === 'https://cdn.kwestiasmaku.test/zurek.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          return new Response(JSON.stringify({ commit: { sha: 'sha-clean-url-1' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const duplicatedWithTracking =
        'https://blog.example.com/przepis?fbclid=abc&utm_source=ig&keep=1' +
        'https://blog.example.com/przepis?utm_medium=social&keep=1';

      const res = await handler.POST(
        createPostRequest({ mode: 'url', url: duplicatedWithTracking }, { token: 'secret-key' })
      );

      expect(res.status).toBe(201);
      expect(scrapedUrls).toEqual(['https://blog.example.com/przepis?keep=1']);
      const body = (await res.json()) as AddRecipeApiSuccessResponse;
      expect(body.recipe.sourceUrl).toBe('https://blog.example.com/przepis?keep=1');
    });

    it('rejects short (< 30) and overlong (> 30,000) recipeText with 400 INVALID_TEXT (AC-6)', async () => {
      const fetchMock = vi.fn();
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const shortRes = await handler.POST(
        createPostRequest({ mode: 'text', recipeText: 'Za krótki tekst.' }, { token: 'secret-key' })
      );
      expect(shortRes.status).toBe(400);
      expect(((await shortRes.json()) as AddRecipeApiErrorResponse).code).toBe('INVALID_TEXT');

      const longRes = await handler.POST(
        createPostRequest(
          { mode: 'text', recipeText: 'x'.repeat(30_001) },
          { token: 'secret-key' }
        )
      );
      expect(longRes.status).toBe(400);
      expect(((await longRes.json()) as AddRecipeApiErrorResponse).code).toBe('INVALID_TEXT');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails fast with 503 AI_NOT_CONFIGURED or 503 GITHUB_NOT_CONFIGURED before scraping', async () => {
      const fetchMock = vi.fn();

      const noAiHandler = createAddRecipeHandler({
        env: { RECIPE_API_KEY: 'secret-key', GITHUB_TOKEN: 'ghp_write' },
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });
      const noAiRes = await noAiHandler.POST(
        createPostRequest({ mode: 'url', url: 'https://example.com/zurek' }, { token: 'secret-key' })
      );
      expect(noAiRes.status).toBe(503);
      expect(((await noAiRes.json()) as AddRecipeApiErrorResponse).code).toBe('AI_NOT_CONFIGURED');

      const noGhHandler = createAddRecipeHandler({
        env: { RECIPE_API_KEY: 'secret-key', AI_GATEWAY_API_KEY: 'gw_key' },
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });
      const noGhRes = await noGhHandler.POST(
        createPostRequest({ mode: 'url', url: 'https://example.com/zurek' }, { token: 'secret-key' })
      );
      expect(noGhRes.status).toBe(503);
      expect(((await noGhRes.json()) as AddRecipeApiErrorResponse).code).toBe(
        'GITHUB_NOT_CONFIGURED'
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('AC-9: SSRF blocking for private/metadata/loopback/file URLs and redirect hops', () => {
    const blockedUrls = [
      'http://127.0.0.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://[::1]/',
      'file:///etc/passwd',
      'http://localhost/admin',
    ];

    it.each(blockedUrls)('blocks %s with 400 BLOCKED_URL before connecting', async (url) => {
      const fetchMock = vi.fn();
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest({ mode: 'url', url }, { token: 'secret-key' })
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('BLOCKED_URL');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('blocks a public URL that redirects (302) to 169.254.169.254 with 400 BLOCKED_URL', async () => {
      const calledUrls: string[] = [];
      const fetchMock: FetchFn = vi.fn(async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url === 'https://redirect.example.com/recipe') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
          });
        }
        throw new Error(`Should never fetch blocked redirect hop: ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://redirect.example.com/recipe' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('BLOCKED_URL');
      expect(calledUrls).toEqual(['https://redirect.example.com/recipe']);
    });
  });

  describe('AC-1 & AC-12: Fast JSON-LD happy path & slug collision suffix', () => {
    it('skips r.jina.ai, uses Tier 1 AI Gateway, appends -2 on slug collision, commits and returns 201', async () => {
      const calledUrls: string[] = [];
      const pngBytes = createValidPngBytes();
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calledUrls.push(url);

        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ login: 'phxphoenix' }), { status: 200 });
        }
        if (url === 'https://kwestiasmaku.test/zurek') {
          return new Response(jsonLdRecipeHtml(), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          // Verify pruned JSON-LD does not send bulky reviews
          const reqBody = String(init?.body ?? '');
          expect(reqBody).not.toContain('reviewBody');
          return openAiCompletionResponse(createSampleAiDraft());
        }
        if (url === 'https://cdn.kwestiasmaku.test/zurek.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(
            JSON.stringify([{ name: 'zurek-staropolski.json', type: 'file' }]),
            { status: 200 }
          );
        }
        if (
          method === 'PUT' &&
          url.includes('/contents/src/content/recipes/zurek-staropolski-2.json')
        ) {
          return new Response(JSON.stringify({ commit: { sha: 'commit-sha-fast-201' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv(),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://kwestiasmaku.test/zurek' },
          { origin: 'https://phxphoenix.github.io', token: 'ghp_owner_secret_pat' }
        )
      );

      expect(res.status).toBe(201);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://phxphoenix.github.io');
      expect(res.headers.get('cache-control')).toBe('no-store');

      const body = (await res.json()) as AddRecipeApiSuccessResponse;
      expect(body.commitSha).toBe('commit-sha-fast-201');
      expect(body.provider).toBe('vercel-ai-gateway');
      expect(body.model).toBe('google/gemini-2.5-flash');
      expect(body.scrapeStrategy).toBe('direct_jsonld');
      expect(body.imagesPersistedCount).toBe(0);
      expect(body.fallbackImageUsed).toBe(false);
      expect(body.recipe.slug).toBe('zurek-staropolski-2');
      expect(body.recipe.id).toBe('zurek-staropolski-2');
      expect(body.recipe.images.filter((i) => i.isMain)).toHaveLength(1);
      expect(serverRecipeSchema.safeParse(body.recipe).success).toBe(true);
      expect(serverRecipeSchema.safeParse(body.previewRecipe).success).toBe(true);

      // Must NOT have called r.jina.ai
      expect(calledUrls.some((u) => u.includes('r.jina.ai'))).toBe(false);

      // Verify structured log contains telemetry and ZERO secrets
      const loggedLines = infoSpy.mock.calls.map((c) => String(c[0]));
      const completedLog = loggedLines.find((line) => line.includes('add_recipe_completed'));
      expect(completedLog).toBeDefined();
      expect(completedLog).not.toContain('ghp_owner_secret_pat');
      expect(completedLog).not.toContain('gw_test_key');
      expect(completedLog).not.toContain('ghp_server_write_token');
    });
  });

  describe('AC-3: Cloudflare 403 + blocked Jina -> 422 SCRAPE_BLOCKED with zero AI calls', () => {
    it('returns 422 SCRAPE_BLOCKED with sourceUrl and invokes zero AI providers', async () => {
      const calledUrls: string[] = [];
      const fetchMock: FetchFn = vi.fn(async (input) => {
        const url = String(input);
        calledUrls.push(url);

        if (url === 'https://simplehomeedit.test/blocked-recipe') {
          return new Response('<html><title>Just a moment...</title></html>', { status: 403 });
        }
        if (url === 'https://r.jina.ai/https://simplehomeedit.test/blocked-recipe') {
          return new Response('Just a moment... Verify you are human.', { status: 200 });
        }
        throw new Error(`Unexpected call when scrape is blocked: ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://simplehomeedit.test/blocked-recipe' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(422);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('SCRAPE_BLOCKED');
      expect(body.sourceUrl).toBe('https://simplehomeedit.test/blocked-recipe');
      expect(calledUrls.some((u) => u.includes('ai-gateway') || u.includes('openrouter'))).toBe(
        false
      );
    });
  });

  describe('AC-4: Zero-retry Tier 1 HTTP 402 failover to OpenRouter & total failure 502', () => {
    it('fails over immediately on Tier 1 HTTP 402 to Tier 2 OpenRouter and returns 201', async () => {
      let gatewayCalls = 0;
      const pngBytes = createValidPngBytes();

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url === 'https://kwestiasmaku.test/zurek') {
          return new Response(jsonLdRecipeHtml(), {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          gatewayCalls += 1;
          return new Response(JSON.stringify({ error: 'Payment Required / Quota Exceeded' }), {
            status: 402,
          });
        }
        if (url === 'https://openrouter.ai/api/v1/chat/completions') {
          return openAiCompletionResponse(createSampleAiDraft());
        }
        if (url === 'https://cdn.kwestiasmaku.test/zurek.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          return new Response(JSON.stringify({ commit: { sha: 'sha-openrouter-win' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://kwestiasmaku.test/zurek' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(201);
      expect(gatewayCalls).toBe(1);
      const body = (await res.json()) as AddRecipeApiSuccessResponse;
      expect(body.provider).toBe('openrouter');
      expect(body.commitSha).toBe('sha-openrouter-win');
    });

    it('returns 502 AI_PROVIDER_FAILED when all configured AI tiers fail', async () => {
      const fetchMock: FetchFn = vi.fn(async (input) => {
        const url = String(input);
        if (url === 'https://kwestiasmaku.test/zurek') {
          return new Response(jsonLdRecipeHtml(), { status: 200 });
        }
        if (
          url === 'https://ai-gateway.vercel.sh/v1/chat/completions' ||
          url === 'https://openrouter.ai/api/v1/chat/completions'
        ) {
          return new Response('Upstream error', { status: 503 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://kwestiasmaku.test/zurek' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(502);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('AI_PROVIDER_FAILED');
      expect(body.retryable).toBe(true);
    });
  });

  describe('AC-5: Ephemeral fbcdn.net image -> single atomic Git Data commit + previewRecipe raw URL', () => {
    it('persists ephemeral fbcdn image and JSON in one atomic Git commit and rewrites previewRecipe URL', async () => {
      const ephemeralUrl = 'https://scontent.xx.fbcdn.net/v/t39.photo.png?oe=65F12345';
      const pngBytes = createValidPngBytes(900, 600, 7_000);
      const gitSteps: string[] = [];
      let treePaths: string[] = [];
      let blobIdx = 0;

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url === 'https://facebook.com/post/123') {
          return new Response(jsonLdRecipeHtml(ephemeralUrl), {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(
            createSampleAiDraft({
              images: [{ url: ephemeralUrl, caption: 'Żurek z Facebooka', isMain: true }],
            })
          );
        }
        if (url === ephemeralUrl) {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
          gitSteps.push('GET_REF');
          return new Response(JSON.stringify({ object: { sha: 'base-head-sha' } }), { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/git/commits/base-head-sha')) {
          gitSteps.push('GET_COMMIT');
          return new Response(JSON.stringify({ tree: { sha: 'base-tree-sha' } }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/git/blobs')) {
          gitSteps.push('POST_BLOB');
          blobIdx += 1;
          return new Response(JSON.stringify({ sha: `blob-${blobIdx}` }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/trees')) {
          gitSteps.push('POST_TREE');
          const parsedBody = JSON.parse(String(init?.body)) as {
            tree: Array<{ path: string }>;
          };
          treePaths = parsedBody.tree.map((t) => t.path);
          return new Response(JSON.stringify({ sha: 'new-tree-sha' }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          gitSteps.push('POST_COMMIT');
          return new Response(JSON.stringify({ sha: 'atomic-sha-fb-777' }), { status: 201 });
        }
        if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
          gitSteps.push('PATCH_REF');
          return new Response(JSON.stringify({ object: { sha: 'atomic-sha-fb-777' } }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://facebook.com/post/123' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as AddRecipeApiSuccessResponse;
      expect(body.commitSha).toBe('atomic-sha-fb-777');
      expect(body.imagesPersistedCount).toBe(1);
      expect(body.fallbackImageUsed).toBe(false);
      expect(body.recipe.images[0]?.url).toBe('/images/recipes/zurek-staropolski-main.png');
      expect(body.previewRecipe.images[0]?.url).toBe(
        'https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/atomic-sha-fb-777/public/images/recipes/zurek-staropolski-main.png'
      );
      expect(gitSteps).toEqual([
        'GET_REF',
        'GET_COMMIT',
        'POST_BLOB',
        'POST_BLOB',
        'POST_TREE',
        'POST_COMMIT',
        'PATCH_REF',
      ]);
      expect(treePaths).toEqual([
        'src/content/recipes/zurek-staropolski.json',
        'public/images/recipes/zurek-staropolski-main.png',
      ]);
    });
  });

  describe('AC-6: Paste Recipe Text mode (with & without sourceUrl)', () => {
    it('skips scraping, runs fallback image search, defaults sourceUrl/sourceDomain, and returns 201', async () => {
      const pngBytes = createValidPngBytes();
      const calledUrls: string[] = [];
      const fallbackUrl = 'https://upload.wikimedia.org/wikipedia/commons/zurek-soup.png';

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calledUrls.push(url);

        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(
            createSampleAiDraft({
              images: [],
              imageSearchQueries: ['żurek staropolski'],
            })
          );
        }
        if (url.startsWith('https://pl.wikipedia.org/w/api.php')) {
          return new Response(
            JSON.stringify({
              query: {
                pages: {
                  '1': {
                    title: 'Żurek staropolski',
                    thumbnail: { source: fallbackUrl, width: 1000, height: 750 },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        if (
          url.startsWith('https://en.wikipedia.org/w/api.php') ||
          url.startsWith('https://commons.wikimedia.org/w/api.php') ||
          url.startsWith('https://api.openverse.org/v1/images/')
        ) {
          return new Response(JSON.stringify({ query: { pages: {} }, results: [] }), {
            status: 200,
          });
        }
        if (url === fallbackUrl) {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          return new Response(JSON.stringify({ commit: { sha: 'sha-text-mode-1' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const pastedRecipeText =
        'Żurek staropolski babci: 500 ml zakwasu żytniego, 400 g białej kiełbasy, czosnek, majeranek. Gotuj 45 minut i podawaj z jajkiem.';

      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      const res = await handler.POST(
        createPostRequest({ mode: 'text', recipeText: pastedRecipeText }, { token: 'secret-key' })
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as AddRecipeApiSuccessResponse;
      expect(body.scrapeStrategy).toBe('paste_text');
      expect(body.fallbackImageUsed).toBe(true);
      expect(body.recipe.images[0]?.url).toBe(fallbackUrl);
      expect(body.recipe.sourceUrl).toBe(
        'https://ulubione-przepisy-kasi.vercel.app/przepis/zurek-staropolski'
      );
      expect(body.recipe.sourceDomain).toBe('własny przepis');
      expect(serverRecipeSchema.safeParse(body.recipe).success).toBe(true);
      expect(calledUrls.some((u) => u.includes('r.jina.ai'))).toBe(false);

      // Ensure raw pasted recipe text is NEVER logged
      const allLogs = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(allLogs).not.toContain('Żurek staropolski babci');
    });

    it('preserves cleaned optional sourceUrl in paste-text mode, falls back to /favicon.svg when search fails, and rejects blocked sourceUrl', async () => {
      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(
            createSampleAiDraft({
              images: [],
              imageSearchQueries: ['zupa pomidorowa'],
            })
          );
        }
        if (
          url.includes('wikipedia.org') ||
          url.includes('wikimedia.org') ||
          url.includes('openverse.org')
        ) {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          return new Response(JSON.stringify({ commit: { sha: 'sha-text-with-url' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const okRes = await handler.POST(
        createPostRequest(
          {
            mode: 'text',
            recipeText: 'Przepis na pyszną zupę pomidorową ze świeżych pomidorów i bazylii.',
            sourceUrl: 'https://simplehomeedit.test/soup?fbclid=xyz&keep=1',
          },
          { token: 'secret-key' }
        )
      );

      expect(okRes.status).toBe(201);
      const okBody = (await okRes.json()) as AddRecipeApiSuccessResponse;
      expect(okBody.scrapeStrategy).toBe('paste_text');
      expect(okBody.fallbackImageUsed).toBe(true);
      expect(okBody.recipe.images[0]?.url).toBe('/favicon.svg');
      expect(okBody.recipe.sourceUrl).toBe('https://simplehomeedit.test/soup?keep=1');
      expect(okBody.recipe.sourceDomain).toBe('simplehomeedit.test');
      expect(serverRecipeSchema.safeParse(okBody.recipe).success).toBe(true);

      const blockedSourceRes = await handler.POST(
        createPostRequest(
          {
            mode: 'text',
            recipeText: 'Przepis na pyszną zupę pomidorową ze świeżych pomidorów i bazylii.',
            sourceUrl: 'http://127.0.0.1/internal-post',
          },
          { token: 'secret-key' }
        )
      );

      expect(blockedSourceRes.status).toBe(400);
      expect(((await blockedSourceRes.json()) as AddRecipeApiErrorResponse).code).toBe(
        'BLOCKED_URL'
      );
    });
  });

  describe('GitHub write fallback, malformed requests & unexpected error safety', () => {
    it('falls back to caller GitHub PAT for commits when server GITHUB_TOKEN is unset', async () => {
      const pngBytes = createValidPngBytes();
      let putAuthHeader = '';

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = (init?.headers ?? {}) as Record<string, string>;

        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ login: 'phxphoenix' }), { status: 200 });
        }
        if (url === 'https://kwestiasmaku.test/zurek') {
          return new Response(jsonLdRecipeHtml(), { status: 200 });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(createSampleAiDraft());
        }
        if (url === 'https://cdn.kwestiasmaku.test/zurek.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          putAuthHeader = headers.Authorization ?? '';
          return new Response(JSON.stringify({ commit: { sha: 'sha-caller-pat' } }), {
            status: 201,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ GITHUB_TOKEN: '' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://kwestiasmaku.test/zurek' },
          { token: 'ghp_caller_write_pat_999' }
        )
      );

      expect(res.status).toBe(201);
      expect(putAuthHeader).toBe('Bearer ghp_caller_write_pat_999');
    });

    it('rejects invalid JSON syntax and unknown request fields with 400 INVALID_REQUEST', async () => {
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: vi.fn(),
        dnsLookup: PUBLIC_DNS,
      });

      const badJsonRes = await handler.POST(
        createPostRequest(null, { token: 'secret-key', rawBody: '{not-valid-json' })
      );
      expect(badJsonRes.status).toBe(400);
      expect(((await badJsonRes.json()) as AddRecipeApiErrorResponse).code).toBe('INVALID_REQUEST');

      const extraKeyRes = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://example.com/a', unexpected: true },
          { token: 'secret-key' }
        )
      );
      expect(extraKeyRes.status).toBe(400);
      expect(((await extraKeyRes.json()) as AddRecipeApiErrorResponse).code).toBe('INVALID_REQUEST');
    });

    it('returns 500 UNKNOWN without leaking secrets or stack traces on unexpected errors', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: vi.fn(),
        dnsLookup: PUBLIC_DNS,
        generateRequestId: () => {
          throw new Error('Crash with secret ghp_leaked_token_123456');
        },
      });

      // Trigger unexpected error inside try block via throwing dnsLookup or now
      const crashingHandler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: vi.fn(),
        dnsLookup: PUBLIC_DNS,
        now: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            if (calls === 2) {
              throw new Error('Internal failure with ghp_leaked_secret_999');
            }
            return 1_000;
          };
        })(),
      });

      // Sanity check handler exists
      expect(handler).toBeDefined();

      const res = await crashingHandler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://example.com/zurek' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(500);
      const rawText = await res.text();
      expect(rawText).not.toContain('ghp_leaked_secret_999');
      expect(rawText).not.toContain('at ');
      const parsed = JSON.parse(rawText) as AddRecipeApiErrorResponse;
      expect(parsed.code).toBe('UNKNOWN');
      expect(errorSpy).toHaveBeenCalled();
    });

    it('returns 403 GITHUB_WRITE_FORBIDDEN with generated recipe payload when GitHub write is forbidden', async () => {
      const pngBytes = createValidPngBytes();

      const fetchMock: FetchFn = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url === 'https://kwestiasmaku.test/zurek') {
          return new Response(jsonLdRecipeHtml(), { status: 200 });
        }
        if (url === 'https://ai-gateway.vercel.sh/v1/chat/completions') {
          return openAiCompletionResponse(createSampleAiDraft());
        }
        if (url === 'https://cdn.kwestiasmaku.test/zurek.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (method === 'GET' && url.includes('/contents/src/content/recipes')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (method === 'PUT' && url.includes('/contents/src/content/recipes/zurek-staropolski.json')) {
          return new Response(JSON.stringify({ message: 'Resource not accessible by PAT' }), {
            status: 403,
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });

      const handler = createAddRecipeHandler({
        env: baseEnv({ RECIPE_API_KEY: 'secret-key' }),
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      const res = await handler.POST(
        createPostRequest(
          { mode: 'url', url: 'https://kwestiasmaku.test/zurek' },
          { token: 'secret-key' }
        )
      );

      expect(res.status).toBe(403);
      const body = (await res.json()) as AddRecipeApiErrorResponse;
      expect(body.code).toBe('GITHUB_WRITE_FORBIDDEN');
      expect(body.recipe?.slug).toBe('zurek-staropolski');
      expect(serverRecipeSchema.safeParse(body.recipe).success).toBe(true);
    });
  });
});
