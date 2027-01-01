// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { logError, logInfo, redactLogData } from '../../src/server/logger';
import {
  authorizeRequest,
  buildCorsHeaders,
  extractBearerToken,
  isAllowedOrigin,
  isBlockedIp,
  isSafeImageFilename,
  readJsonBodyWithLimit,
  readResponseBufferWithLimit,
  readResponseTextWithLimit,
  safeFetch,
  sanitizeSlug,
  timingSafeSecretEqual,
  validatePublicHttpUrl,
} from '../../src/server/security';
import { PipelineError } from '../../src/server/types';

describe('server security primitives', () => {
  describe('CORS allowlist (AC-10)', () => {
    it('allows Vercel, GitHub Pages, localhost dev, and configured ALLOWED_ORIGINS', () => {
      expect(isAllowedOrigin('https://ulubione-przepisy-kasi.vercel.app')).toBe(true);
      expect(isAllowedOrigin('https://phxphoenix.github.io')).toBe(true);
      expect(isAllowedOrigin('http://localhost:4321')).toBe(true);
      expect(isAllowedOrigin('http://127.0.0.1:3000')).toBe(true);
      expect(
        isAllowedOrigin('https://staging.example.com', {
          ALLOWED_ORIGINS: 'https://staging.example.com, *',
        })
      ).toBe(true);
    });

    it('rejects localhost and 127.0.0.1 origins when VERCEL_ENV=production', () => {
      expect(
        isAllowedOrigin('http://localhost:4321', { VERCEL_ENV: 'production' })
      ).toBe(false);
      expect(
        isAllowedOrigin('http://127.0.0.1:3000', { VERCEL_ENV: 'production' })
      ).toBe(false);
      expect(
        isAllowedOrigin('http://localhost:4321', { VERCEL_ENV: 'preview' })
      ).toBe(true);
      expect(
        isAllowedOrigin('http://localhost:4321', { VERCEL_ENV: 'development' })
      ).toBe(true);
    });

    it('rejects untrusted origins and never allows wildcard *', () => {
      expect(isAllowedOrigin('https://evil.example')).toBe(false);
      expect(isAllowedOrigin('https://phxphoenix.github.io.evil.com')).toBe(false);
      expect(isAllowedOrigin('https://evil.example', { ALLOWED_ORIGINS: '*' })).toBe(false);
      expect(isAllowedOrigin(null)).toBe(false);
      expect(isAllowedOrigin('')).toBe(false);
    });

    it('emits exact Access-Control-Allow-Origin and Vary: Origin for trusted origins, omits ACAO for untrusted', () => {
      const ghHeaders = buildCorsHeaders('https://phxphoenix.github.io');
      expect(ghHeaders['Access-Control-Allow-Origin']).toBe('https://phxphoenix.github.io');
      expect(ghHeaders['Vary']).toBe('Origin');
      expect(ghHeaders['Access-Control-Allow-Methods']).toBe('POST, OPTIONS');
      expect(ghHeaders['Access-Control-Allow-Headers']).toContain('Authorization');

      const evilHeaders = buildCorsHeaders('https://evil.example');
      expect(evilHeaders['Access-Control-Allow-Origin']).toBeUndefined();
      expect(evilHeaders['Vary']).toBe('Origin');
    });
  });

  describe('Fail-fast Bearer AuthZ (AC-8)', () => {
    it('extracts Bearer token strictly and compares secrets in constant time', () => {
      const validReq = new Request('https://example.com/api/add-recipe', {
        headers: { Authorization: 'Bearer secret-token-123' },
      });
      expect(extractBearerToken(validReq)).toBe('secret-token-123');

      const missingReq = new Request('https://example.com/api/add-recipe');
      expect(extractBearerToken(missingReq)).toBeNull();

      const basicReq = new Request('https://example.com/api/add-recipe', {
        headers: { Authorization: 'Basic abc123' },
      });
      expect(extractBearerToken(basicReq)).toBeNull();

      expect(timingSafeSecretEqual('same-secret', 'same-secret')).toBe(true);
      expect(timingSafeSecretEqual('same-secret', 'different')).toBe(false);
      expect(timingSafeSecretEqual('short', 'much-longer-secret')).toBe(false);
    });

    it('rejects missing or malformed Authorization header with 401 before calling fetch', async () => {
      const fetchMock = vi.fn();
      const req = new Request('https://example.com/api/add-recipe', { method: 'POST' });

      const result = await authorizeRequest(req, { fetchImpl: fetchMock, env: {} });
      expect(result).toMatchObject({
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('authorizes via RECIPE_API_KEY without calling GitHub API', async () => {
      const fetchMock = vi.fn();
      const req = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { Authorization: 'Bearer my-super-secret-key' },
      });

      const result = await authorizeRequest(req, {
        fetchImpl: fetchMock,
        env: { RECIPE_API_KEY: 'my-super-secret-key' },
      });
      expect(result).toEqual({
        authorized: true,
        method: 'api_key',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('authorizes GitHub PAT matching default ALLOWED_GITHUB_USERS (phxphoenix)', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        expect(String(url)).toBe('https://api.github.com/user');
        return new Response(JSON.stringify({ login: 'PhxPhoenix' }), { status: 200 });
      });
      const req = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { Authorization: 'Bearer github_pat_owner' },
      });

      const result = await authorizeRequest(req, { fetchImpl: fetchMock, env: {} });
      expect(result).toEqual({
        authorized: true,
        method: 'github_allowlist',
        githubLogin: 'PhxPhoenix',
        callerGithubPat: 'github_pat_owner',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid GitHub PAT (401 from /user) with 401 UNAUTHORIZED', async () => {
      const fetchMock = vi.fn(async () => new Response('Bad credentials', { status: 401 }));
      const req = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { Authorization: 'Bearer invalid_pat' },
      });

      const result = await authorizeRequest(req, { fetchImpl: fetchMock, env: {} });
      expect(result).toMatchObject({
        authorized: false,
        status: 401,
        code: 'UNAUTHORIZED',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects third-party valid GitHub PAT without push permissions with 403 FORBIDDEN', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ login: 'random-stranger' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ permissions: { pull: true, push: false, admin: false } }),
          { status: 200 }
        );
      });
      const req = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { Authorization: 'Bearer stranger_pat' },
      });

      const result = await authorizeRequest(req, { fetchImpl: fetchMock, env: {} });
      expect(result).toMatchObject({
        authorized: false,
        status: 403,
        code: 'FORBIDDEN',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('authorizes collaborator GitHub PAT with push permission on repository', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ login: 'kasia-collab' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ permissions: { pull: true, push: true, admin: false } }),
          { status: 200 }
        );
      });
      const req = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { Authorization: 'Bearer collab_pat' },
      });

      const result = await authorizeRequest(req, { fetchImpl: fetchMock, env: {} });
      expect(result).toEqual({
        authorized: true,
        method: 'github_repo_push',
        githubLogin: 'kasia-collab',
        callerGithubPat: 'collab_pat',
      });
    });
  });

  describe('SSRF IP & URL validation and manual redirect safeFetch (AC-9)', () => {
    it('blocks private, loopback, link-local, CGNAT, metadata, IPv6, IPv4-mapped IPv6, and NAT64 IPs', () => {
      const blocked = [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.5',
        '172.16.0.1',
        '172.31.255.255',
        '192.168.1.10',
        '169.254.169.254',
        '100.64.0.1',
        '100.127.255.254',
        '0.0.0.0',
        '224.0.0.1',
        '255.255.255.255',
        '::1',
        '::',
        'fc00::1',
        'fd12:3456:789a::1',
        'fe80::1',
        'fe80::1%eth0',
        'ff02::1',
        '2001:db8::1',
        '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
        '2001::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
        '::ffff:10.0.0.1',
        '64:ff9b::169.254.169.254',
        '64:ff9b::a9fe:a9fe',
        '64:ff9b::127.0.0.1',
        'not-an-ip',
      ];
      for (const ip of blocked) {
        expect(isBlockedIp(ip), `Expected IP ${ip} to be blocked`).toBe(true);
      }

      const allowed = [
        '93.184.216.34',
        '1.1.1.1',
        '8.8.8.8',
        '172.15.255.255',
        '172.32.0.1',
        '2606:2800:220:1:248:1893:25c8:1946',
      ];
      for (const ip of allowed) {
        expect(isBlockedIp(ip), `Expected public IP ${ip} to be allowed`).toBe(false);
      }
    });

    it('blocks direct private/metadata/non-HTTP URLs and DNS names resolving to private IPs', async () => {
      const badUrls = [
        'http://127.0.0.1/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.5/internal',
        'http://[::1]/',
        'http://[::ffff:127.0.0.1]/',
        'http://localhost:8080/secret',
        'http://printer.local/status',
        'file:///etc/passwd',
        'https://user:pass@example.com/recipe',
      ];

      for (const url of badUrls) {
        await expect(
          validatePublicHttpUrl(url, {
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          })
        ).rejects.toMatchObject({
          status: 400,
          code: 'BLOCKED_URL',
        });
      }

      // DNS resolution returning a mix of public + private IP must be blocked
      await expect(
        validatePublicHttpUrl('https://rebind.example.com/recipe', {
          dnsLookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '169.254.169.254', family: 4 },
          ],
        })
      ).rejects.toMatchObject({
        status: 400,
        code: 'BLOCKED_URL',
      });
    });

    it('re-validates every manual redirect hop and blocks redirect to 169.254.169.254', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual');
        if (String(url) === 'https://public.example.com/start') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
          });
        }
        throw new Error('Should never fetch blocked redirect destination');
      });

      await expect(
        safeFetch('https://public.example.com/start', {
          fetchImpl: fetchMock,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        })
      ).rejects.toMatchObject({
        status: 400,
        code: 'BLOCKED_URL',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('preserves Authorization on same-origin redirects and strips credentials on cross-origin redirects', async () => {
      const seenHeaders: Array<{ url: string; headers: Headers }> = [];
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        seenHeaders.push({ url: target, headers: new Headers(init?.headers) });
        if (target === 'https://origin-a.example.com/start') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://origin-a.example.com/same-origin' },
          });
        }
        if (target === 'https://origin-a.example.com/same-origin') {
          return new Response(null, {
            status: 307,
            headers: { Location: 'https://origin-b.example.com/cross-origin' },
          });
        }
        return new Response('done', { status: 200 });
      });

      const res = await safeFetch('https://origin-a.example.com/start', {
        headers: {
          Authorization: 'Bearer secret-token',
          'Proxy-Authorization': 'Basic proxy-secret',
          Cookie: 'session=abc123',
          'x-api-key': 'api-key-secret',
          'x-goog-api-key': 'goog-key-secret',
          Accept: 'text/plain',
        },
        fetchImpl: fetchMock,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      expect(res.response.status).toBe(200);
      expect(seenHeaders).toHaveLength(3);

      // Same-origin hop preserves credential headers
      expect(seenHeaders[1]?.headers.get('authorization')).toBe('Bearer secret-token');
      expect(seenHeaders[1]?.headers.get('cookie')).toBe('session=abc123');

      // Cross-origin hop strips all sensitive credential headers while keeping non-sensitive ones
      const cross = seenHeaders[2]!.headers;
      expect(cross.get('authorization')).toBeNull();
      expect(cross.get('proxy-authorization')).toBeNull();
      expect(cross.get('cookie')).toBeNull();
      expect(cross.get('x-api-key')).toBeNull();
      expect(cross.get('x-goog-api-key')).toBeNull();
      expect(cross.get('accept')).toBe('text/plain');
    });

    it('strips Referer on https-to-http downgrade redirects and converts POST to GET on 301/302/303', async () => {
      const seenCalls: Array<{
        url: string;
        method: string;
        headers: Headers;
        body: BodyInit | null | undefined;
      }> = [];

      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        seenCalls.push({
          url: target,
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
          body: init?.body,
        });
        if (target === 'https://origin-a.example.com/submit') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://origin-a.example.com/landing' },
          });
        }
        return new Response('ok', { status: 200 });
      });

      const res = await safeFetch('https://origin-a.example.com/submit', {
        method: 'POST',
        headers: {
          Referer: 'https://origin-a.example.com/form',
          'Content-Type': 'application/json',
          'Content-Length': '12',
          Authorization: 'Bearer secret-token',
        },
        body: '{"ok":true}',
        fetchImpl: fetchMock,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      expect(res.response.status).toBe(200);
      expect(seenCalls).toHaveLength(2);
      const redirected = seenCalls[1]!;
      expect(redirected.method).toBe('GET');
      expect(redirected.body).toBeUndefined();
      expect(redirected.headers.get('content-type')).toBeNull();
      expect(redirected.headers.get('content-length')).toBeNull();
      expect(redirected.headers.get('referer')).toBeNull();
      expect(redirected.headers.get('authorization')).toBeNull();
    });

    it('follows valid public redirects up to maxRedirects and fails if exceeded', async () => {
      let hop = 0;
      const fetchMock = vi.fn(async () => {
        hop += 1;
        if (hop <= 2) {
          return new Response(null, {
            status: 301,
            headers: { Location: `/step-${hop}` },
          });
        }
        return new Response('ok', { status: 200 });
      });

      const ok = await safeFetch('https://public.example.com/step-0', {
        fetchImpl: fetchMock,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(ok.response.status).toBe(200);
      expect(ok.finalUrl).toBe('https://public.example.com/step-2');
      expect(ok.redirectCount).toBe(2);

      const loopFetch = vi.fn(async () => {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://public.example.com/loop' },
        });
      });

      await expect(
        safeFetch('https://public.example.com/loop', {
          maxRedirects: 2,
          fetchImpl: loopFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        })
      ).rejects.toMatchObject({
        status: 400,
        code: 'BLOCKED_URL',
      });
    });
  });

  describe('Streaming body limits, slug/filename sanitization & redacting logger', () => {
    it('enforces 64 KB JSON request body limit with 413 PAYLOAD_TOO_LARGE', async () => {
      const okReq = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'url', url: 'https://example.com/a' }),
      });
      await expect(readJsonBodyWithLimit(okReq)).resolves.toEqual({
        mode: 'url',
        url: 'https://example.com/a',
      });

      const hugePayload = JSON.stringify({ mode: 'text', recipeText: 'a'.repeat(70_000) });
      const hugeReq = new Request('https://example.com/api/add-recipe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: hugePayload,
      });
      await expect(readJsonBodyWithLimit(hugeReq)).rejects.toMatchObject({
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    });

    it('enforces streamed response byte caps regardless of Content-Length', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      const response = new Response(stream);
      await expect(readResponseBufferWithLimit(response, 1024)).rejects.toBeInstanceOf(
        PipelineError
      );

      const okRes = new Response('Zażółć gęślą jaźń');
      await expect(readResponseTextWithLimit(okRes, 1024)).resolves.toBe('Zażółć gęślą jaźń');
    });

    it('sanitizes slugs with Polish diacritics and rejects path traversal filenames', () => {
      expect(sanitizeSlug('Żurek świąteczny z kiełbasą!')).toBe('zurek-swiateczny-z-kielbasa');
      expect(sanitizeSlug('../../etc/passwd')).toBe('etc-passwd');
      expect(sanitizeSlug('a'.repeat(120)).length).toBeLessThanOrEqual(80);

      expect(isSafeImageFilename('zupa-pomidorowa-main.jpg')).toBe(true);
      expect(isSafeImageFilename('ciasto-step-1.webp')).toBe(true);
      expect(isSafeImageFilename('../secret.jpg')).toBe(false);
      expect(isSafeImageFilename('sub/file.png')).toBe(false);
      expect(isSafeImageFilename('xss.svg')).toBe(false);
      expect(isSafeImageFilename('favicon.ico')).toBe(false);
    });

    it('redacts sensitive keys and token patterns in structured single-line JSON logs', () => {
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const redacted = redactLogData({
        requestId: 'req-1',
        authorization: 'Bearer ghp_secret123456',
        token: 'tok_abc',
        apiKey: 'sk-12345',
        secret: 'top-secret',
        recipeText: 'Tajny przepis babci na sernik',
        password: 'pw',
        nested: {
          xGoogApiKey: 'AIzaSyDummyKey1234567890',
          safeField: 'visible',
          leakedHeader: 'Bearer supersecrettoken',
          leakedJwt: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ2ZXJjZWwtb2lkYyJ9.signaturePart12345',
          leakedJina: 'jina_1234567890abcdef',
          assignedJina: 'key=jina_1234567890abcdef',
        },
      }) as Record<string, unknown>;

      expect(redacted.authorization).toBe('[REDACTED]');
      expect(redacted.token).toBe('[REDACTED]');
      expect(redacted.apiKey).toBe('[REDACTED]');
      expect(redacted.secret).toBe('[REDACTED]');
      expect(redacted.recipeText).toBe('[REDACTED]');
      expect(redacted.password).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).safeField).toBe('visible');
      expect((redacted.nested as Record<string, unknown>).leakedHeader).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).leakedJwt).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).leakedJina).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).assignedJina).toBe('[REDACTED]');

      logInfo('recipe_generated', {
        requestId: 'req-1',
        token: 'ghp_should_not_appear',
        durationMs: 4200,
      });
      logError('recipe_failed', {
        requestId: 'req-2',
        apiKey: 'secret-key',
        reason: 'timeout',
      });

      expect(infoSpy).toHaveBeenCalledTimes(1);
      const infoLine = String(infoSpy.mock.calls[0]?.[0] ?? '');
      expect(infoLine).not.toContain('ghp_should_not_appear');
      expect(JSON.parse(infoLine)).toMatchObject({
        level: 'info',
        event: 'recipe_generated',
        requestId: 'req-1',
        token: '[REDACTED]',
        durationMs: 4200,
      });

      expect(errSpy).toHaveBeenCalledTimes(1);
      const errLine = String(errSpy.mock.calls[0]?.[0] ?? '');
      expect(errLine).not.toContain('secret-key');
      expect(JSON.parse(errLine)).toMatchObject({
        level: 'error',
        event: 'recipe_failed',
        apiKey: '[REDACTED]',
      });
    });
  });
});
