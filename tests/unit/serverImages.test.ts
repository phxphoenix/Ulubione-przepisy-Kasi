// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  downloadEphemeralImages,
  isEphemeralImageUrl,
  isValidImageCandidate,
  parseImageDimensions,
  resolveRecipeImages,
  searchFallbackImagesParallel,
  verifyImageCandidatesParallel,
} from '../../src/server/images';
import type { DnsLookupFn, FetchFn, ImageCandidate } from '../../src/server/types';

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

function makePngBuffer(width: number, height: number, totalSize = 6_000): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(Math.max(totalSize, 32));
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR chunk length (13) + 'IHDR'
  buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

function makeGifBuffer(width: number, height: number, totalSize = 6_000): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(Math.max(totalSize, 24));
  // GIF89a
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const view = new DataView(buf.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return buf;
}

function makeWebpVp8xBuffer(width: number, height: number, totalSize = 6_000): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(Math.max(totalSize, 32));
  // RIFF....WEBP VP8X
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x58], 12);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeJpegBuffer(width: number, height: number, totalSize = 6_000): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(Math.max(totalSize, 32));
  // SOI
  buf[0] = 0xff;
  buf[1] = 0xd8;
  // APP0 segment (length 16)
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[4] = 0x00;
  buf[5] = 0x10;
  // SOF0 marker at offset 20 (2 + 2 + 16 = 20)
  buf[20] = 0xff;
  buf[21] = 0xc0;
  buf[22] = 0x00;
  buf[23] = 0x11; // length 17
  buf[24] = 0x08; // precision
  const view = new DataView(buf.buffer);
  view.setUint16(25, height, false);
  view.setUint16(27, width, false);
  return buf;
}

describe('server/images', () => {
  describe('parseImageDimensions', () => {
    it('parses PNG, GIF, WebP (VP8X), and JPEG magic-byte headers accurately', () => {
      expect(parseImageDimensions(makePngBuffer(1200, 800))).toMatchObject({
        width: 1200,
        height: 800,
        format: 'png',
      });
      expect(parseImageDimensions(makeGifBuffer(640, 480))).toMatchObject({
        width: 640,
        height: 480,
        format: 'gif',
      });
      expect(parseImageDimensions(makeWebpVp8xBuffer(1024, 768))).toMatchObject({
        width: 1024,
        height: 768,
        format: 'webp',
      });
      expect(parseImageDimensions(makeJpegBuffer(1600, 900))).toMatchObject({
        width: 1600,
        height: 900,
        format: 'jpeg',
      });
    });

    it('returns null for non-image or truncated payloads', () => {
      expect(parseImageDimensions(new TextEncoder().encode('<svg></svg>'))).toBeNull();
      expect(parseImageDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    });

    it('parses WebP VP8 (lossy) and VP8L (lossless) headers', () => {
      const vp8 = new Uint8Array(32);
      vp8.set([0x52, 0x49, 0x46, 0x46], 0);
      vp8.set([0x57, 0x45, 0x42, 0x50], 8);
      vp8.set([0x56, 0x50, 0x38, 0x20], 12);
      vp8.set([0x9d, 0x01, 0x2a], 23);
      new DataView(vp8.buffer).setUint16(26, 800, true);
      new DataView(vp8.buffer).setUint16(28, 600, true);
      expect(parseImageDimensions(vp8)).toMatchObject({ width: 800, height: 600, format: 'webp' });

      const vp8l = new Uint8Array(32);
      vp8l.set([0x52, 0x49, 0x46, 0x46], 0);
      vp8l.set([0x57, 0x45, 0x42, 0x50], 8);
      vp8l.set([0x56, 0x50, 0x38, 0x4c], 12);
      vp8l[20] = 0x2f;
      const bits = ((640 - 1) & 0x3fff) | (((480 - 1) & 0x3fff) << 14);
      new DataView(vp8l.buffer).setUint32(21, bits >>> 0, true);
      expect(parseImageDimensions(vp8l)).toMatchObject({ width: 640, height: 480, format: 'webp' });
    });
  });

  describe('isValidImageCandidate & isEphemeralImageUrl', () => {
    it('rejects SVGs, ICOs, tiny dimensions, social UI icons, and noise paths', () => {
      expect(isValidImageCandidate('https://cdn.example.com/dish.jpg')).toBe(true);
      expect(isValidImageCandidate('https://cdn.example.com/icon.svg')).toBe(false);
      expect(isValidImageCandidate('https://cdn.example.com/favicon.ico')).toBe(false);
      expect(isValidImageCandidate('https://cdn.example.com/thumb-150x150.jpg')).toBe(false);
      expect(isValidImageCandidate('https://cdn.example.com/dish.jpg?w=120')).toBe(false);
      expect(isValidImageCandidate('https://static.xx.fbcdn.net/rsrc.php/v3/ab/r/xyz.png')).toBe(
        false
      );
      expect(isValidImageCandidate('https://cdn.example.com/uploads/avatar-kasia.jpg')).toBe(false);
      expect(
        isValidImageCandidate('https://cdn.example.com/dish.jpg', { width: 100, height: 100 })
      ).toBe(false);
    });

    it('detects ephemeral CDN hosts and expiring query params (oe=, x-expires=)', () => {
      expect(
        isEphemeralImageUrl('https://scontent.xx.fbcdn.net/v/t39.30808-6/photo.jpg?oe=6812ABCD')
      ).toBe(true);
      expect(
        isEphemeralImageUrl('https://scontent.cdninstagram.com/v/t51.2885-15/dish.jpg')
      ).toBe(true);
      expect(
        isEphemeralImageUrl('https://p16-sign.tiktokcdn-us.com/obj/image.webp')
      ).toBe(true);
      expect(
        isEphemeralImageUrl('https://cdn.example.com/signed.jpg?x-expires=1799999999')
      ).toBe(true);
      expect(isEphemeralImageUrl('https://cdn.example.com/static-dish.jpg')).toBe(false);
    });
  });

  describe('verifyImageCandidatesParallel (AC-5)', () => {
    it('probes at most 6 candidates in parallel and rejects tiny/SVG/404/small-byte images', async () => {
      const candidates: ImageCandidate[] = [
        { url: 'https://cdn.example.com/valid-1.jpg', source: 'jsonld' },
        { url: 'https://cdn.example.com/tiny-dim.png', source: 'og' },
        { url: 'https://cdn.example.com/small-bytes.jpg', source: 'dom' },
        { url: 'https://cdn.example.com/svg-mime.jpg', source: 'dom' },
        { url: 'https://cdn.example.com/missing-404.jpg', source: 'dom' },
        { url: 'https://cdn.example.com/valid-2.webp', source: 'dom' },
        { url: 'https://cdn.example.com/seventh-must-not-be-probed.jpg', source: 'dom' },
        { url: 'https://cdn.example.com/eighth-must-not-be-probed.jpg', source: 'dom' },
      ];

      const probedUrls: string[] = [];
      const fetchMock = vi.fn<FetchFn>(async (input, init) => {
        const url = String(input);
        probedUrls.push(url);
        const headers = new Headers(init?.headers);
        expect(headers.get('range')).toBe('bytes=0-65535');

        if (url.endsWith('valid-1.jpg')) {
          return new Response(makeJpegBuffer(1200, 800, 12_000), {
            status: 206,
            headers: {
              'Content-Type': 'image/jpeg',
              'Content-Range': 'bytes 0-11999/12000',
            },
          });
        }
        if (url.endsWith('tiny-dim.png')) {
          return new Response(makePngBuffer(120, 120, 8_000), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (url.endsWith('small-bytes.jpg')) {
          return new Response(makeJpegBuffer(800, 600, 1_500), {
            status: 200,
            headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '1500' },
          });
        }
        if (url.endsWith('svg-mime.jpg')) {
          return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          });
        }
        if (url.endsWith('missing-404.jpg')) {
          return new Response('Not Found', { status: 404 });
        }
        if (url.endsWith('valid-2.webp')) {
          return new Response(makeWebpVp8xBuffer(900, 600, 10_000), {
            status: 200,
            headers: { 'Content-Type': 'image/webp' },
          });
        }
        throw new Error(`Unexpected probe URL: ${url}`);
      });

      const verified = await verifyImageCandidatesParallel(candidates, {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      expect(probedUrls).toHaveLength(6);
      expect(probedUrls).not.toContain('https://cdn.example.com/seventh-must-not-be-probed.jpg');
      expect(verified.map((r) => r.url)).toEqual([
        'https://cdn.example.com/valid-1.jpg',
        'https://cdn.example.com/valid-2.webp',
      ]);
      expect(verified.every((r) => r.status === 'verified')).toBe(true);
    });

    it('retains inconclusive (e.g. hotlink 403) candidates ONLY when zero verified succeed', async () => {
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.endsWith('forbidden.jpg')) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response('Not Found', { status: 404 });
      });

      const results = await verifyImageCandidatesParallel(
        [
          { url: 'https://cdn.example.com/forbidden.jpg', source: 'og' },
          { url: 'https://cdn.example.com/dead.jpg', source: 'dom' },
        ],
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        url: 'https://cdn.example.com/forbidden.jpg',
        status: 'inconclusive',
      });
    });

    it('drops inconclusive candidates when at least one verified succeeds and blocks SSRF image URLs', async () => {
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.endsWith('ok.jpg')) {
          return new Response(makeJpegBuffer(800, 600, 10_000), {
            status: 200,
            headers: { 'Content-Type': 'image/jpeg' },
          });
        }
        return new Response('Forbidden', { status: 403 });
      });

      const results = await verifyImageCandidatesParallel(
        [
          { url: 'http://127.0.0.1/internal.jpg', source: 'dom' },
          { url: 'https://cdn.example.com/forbidden.jpg', source: 'og' },
          { url: 'https://cdn.example.com/ok.jpg', source: 'jsonld' },
        ],
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(results.map((r) => r.url)).toEqual(['https://cdn.example.com/ok.jpg']);
      // 127.0.0.1 must never reach fetchImpl
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('downloadEphemeralImages (AC-5)', () => {
    it('downloads ephemeral fbcdn binary, validates magic bytes, and returns PersistedImageAsset', async () => {
      const jpegBytes = makeJpegBuffer(1080, 1080, 18_000);
      const fetchMock = vi.fn<FetchFn>(async () => {
        return new Response(jpegBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        });
      });

      const ephemeralUrl =
        'https://scontent.xx.fbcdn.net/v/t39.30808-6/sernik.jpg?oe=6811AAAA';

      const { assets, urlMap } = await downloadEphemeralImages(
        [ephemeralUrl, 'https://cdn.example.com/static-dish.jpg'],
        'sernik-baskijski',
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(assets).toHaveLength(1);
      expect(assets[0]).toMatchObject({
        repoPath: 'public/images/recipes/sernik-baskijski-main.jpg',
        publicUrl: '/images/recipes/sernik-baskijski-main.jpg',
        originalUrl: ephemeralUrl,
        contentType: 'image/jpeg',
        sizeBytes: 18_000,
      });
      expect(Buffer.from(assets[0]!.base64Content, 'base64').byteLength).toBe(18_000);
      expect(urlMap.get(ephemeralUrl)).toBe('/images/recipes/sernik-baskijski-main.jpg');
    });

    it('rejects ephemeral downloads with SVG/HTML payload masquerading as JPEG or exceeding 5 MB', async () => {
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.includes('fake-html')) {
          return new Response('<html><body>Not an image</body></html>'.repeat(300), {
            status: 200,
            headers: { 'Content-Type': 'image/jpeg' },
          });
        }
        return new Response(makePngBuffer(1000, 1000, 5_500_000), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': '5500000' },
        });
      });

      const { assets } = await downloadEphemeralImages(
        [
          'https://scontent.xx.fbcdn.net/fake-html.jpg?oe=123',
          'https://scontent.xx.fbcdn.net/huge.png?oe=456',
        ],
        'zupa-dyniowa',
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(assets).toHaveLength(0);
    });
  });

  describe('searchFallbackImagesParallel & resolveRecipeImages (AC-5)', () => {
    it('queries Wikipedia, Wikimedia Commons, and Openverse in parallel and returns a verified dish photo', async () => {
      const pngBytes = makePngBuffer(1200, 800, 15_000);
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.includes('pl.wikipedia.org/w/api.php')) {
          return new Response(
            JSON.stringify({
              query: {
                pages: {
                  '101': {
                    title: 'Pierogi ruskie',
                    thumbnail: {
                      source: 'https://upload.wikimedia.org/wikipedia/commons/pierogi-ruskie.png',
                      width: 1200,
                      height: 800,
                    },
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('en.wikipedia.org') || url.includes('commons.wikimedia.org')) {
          return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
        }
        if (url.includes('api.openverse.org')) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (url === 'https://upload.wikimedia.org/wikipedia/commons/pierogi-ruskie.png') {
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response('Not Found', { status: 404 });
      });

      const match = await searchFallbackImagesParallel(
        'Pierogi ruskie',
        ['Pierogi ruskie', 'Polish dumplings'],
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(match).not.toBeNull();
      expect(match?.url).toBe('https://upload.wikimedia.org/wikipedia/commons/pierogi-ruskie.png');
      expect(match?.caption).toContain('Pierogi ruskie');
    });

    it('falls back safely to /favicon.svg when zero source images exist and all fallback APIs fail', async () => {
      const fetchMock = vi.fn<FetchFn>(async () => new Response('Service Unavailable', { status: 503 }));

      const resolved = await resolveRecipeImages(
        {
          slug: 'tajny-przepis-babci',
          title: 'Tajny przepis babci',
          selectedImages: [],
          scrapedCandidates: [],
          imageSearchQueries: ['Tajny przepis babci'],
        },
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(resolved.fallbackImageUsed).toBe(true);
      expect(resolved.persistedAssets).toHaveLength(0);
      expect(resolved.images).toEqual([
        {
          url: '/favicon.svg',
          caption: 'Tajny przepis babci',
          isMain: true,
        },
      ]);
    });

    it('orchestrates verify -> ephemeral download -> step image URL rewriting', async () => {
      const jpegBytes = makeJpegBuffer(1000, 800, 14_000);
      const fbMain = 'https://scontent.xx.fbcdn.net/v/main.jpg?oe=6811AAAA';
      const fbStep = 'https://scontent.xx.fbcdn.net/v/step1.jpg?oe=6811BBBB';

      const fetchMock = vi.fn<FetchFn>(async () => {
        return new Response(jpegBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        });
      });

      const resolved = await resolveRecipeImages(
        {
          slug: 'ciasto-marchewkowe',
          title: 'Ciasto marchewkowe',
          selectedImages: [
            { url: fbMain, caption: 'Gotowe ciasto', isMain: true },
            { url: fbStep, caption: 'Tarcie marchewki', isMain: false },
          ],
          steps: [{ stepNumber: 1, imageUrl: fbStep }],
        },
        { fetchImpl: fetchMock, dnsLookup: PUBLIC_DNS }
      );

      expect(resolved.fallbackImageUsed).toBe(false);
      expect(resolved.persistedAssets).toHaveLength(2);
      expect(resolved.images).toEqual([
        {
          url: '/images/recipes/ciasto-marchewkowe-main.jpg',
          caption: 'Gotowe ciasto',
          isMain: true,
        },
        {
          url: '/images/recipes/ciasto-marchewkowe-step-1.jpg',
          caption: 'Tarcie marchewki',
          isMain: false,
        },
      ]);
      expect(resolved.stepImageRewrites[fbStep]).toBe(
        '/images/recipes/ciasto-marchewkowe-step-1.jpg'
      );
    });
  });
});
