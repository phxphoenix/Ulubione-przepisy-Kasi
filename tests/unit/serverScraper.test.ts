// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  extractJsonLdRecipe,
  extractVideoCandidates,
  fetchViaJina,
  isChallengeOrErrorText,
  normalizeVideoUrl,
  parseHtmlDocument,
  pruneJsonLdForPrompt,
  scrapeRecipePage,
} from '../../src/server/scraper';
import { PipelineError, type DnsLookupFn, type FetchFn } from '../../src/server/types';
import * as cheerio from 'cheerio';

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

describe('server/scraper', () => {
  describe('isChallengeOrErrorText', () => {
    it('detects Cloudflare and anti-bot challenge titles and bodies', () => {
      expect(isChallengeOrErrorText('Some short text', 'Just a moment...')).toBe(true);
      expect(
        isChallengeOrErrorText(
          'Please verify you are human before accessing simplehomeedit.com'
        )
      ).toBe(true);
      expect(
        isChallengeOrErrorText('Enable JavaScript and cookies to continue')
      ).toBe(true);
      expect(isChallengeOrErrorText('Attention Required! | Cloudflare')).toBe(true);
      expect(isChallengeOrErrorText('   ')).toBe(true);
    });

    it('accepts legitimate recipe prose without false positives', () => {
      const recipeText =
        'Szarlotka na kruchym cieście. Składniki: 500 g mąki pszennej, 250 g masła, 1 kg kwaśnych jabłek, 2 łyżeczki cynamonu. Zagnieć ciasto, schłodź przez 30 minut, upiecz w 180°C przez 50 minut.';
      expect(isChallengeOrErrorText(recipeText, 'Domowa szarlotka')).toBe(false);
    });
  });

  describe('normalizeVideoUrl', () => {
    it('normalizes YouTube watch, short, and youtu.be links to youtube-nocookie embed', () => {
      expect(
        normalizeVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s', 'https://blog.example/')
      ).toMatchObject({
        platform: 'youtube',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
      });

      expect(
        normalizeVideoUrl('https://www.youtube.com/shorts/AbCdEf12345', 'https://blog.example/')
      ).toMatchObject({
        platform: 'youtube',
        url: 'https://www.youtube.com/shorts/AbCdEf12345',
        embedUrl: 'https://www.youtube-nocookie.com/embed/AbCdEf12345',
      });

      expect(
        normalizeVideoUrl('https://youtu.be/XyZ98765432', 'https://blog.example/')
      ).toMatchObject({
        platform: 'youtube',
        embedUrl: 'https://www.youtube-nocookie.com/embed/XyZ98765432',
      });
    });

    it('normalizes Instagram reels/posts, TikTok videos, and direct MP4 URLs', () => {
      expect(
        normalizeVideoUrl('https://www.instagram.com/reels/C8AbCdEf123/?igsh=xyz', 'https://blog.example/')
      ).toMatchObject({
        platform: 'instagram',
        url: 'https://www.instagram.com/reel/C8AbCdEf123/',
        embedUrl: 'https://www.instagram.com/reel/C8AbCdEf123/embed',
      });

      expect(
        normalizeVideoUrl(
          'https://www.tiktok.com/@kasia_gotuje/video/7355112233445566778?is_from_webapp=1',
          'https://blog.example/'
        )
      ).toMatchObject({
        platform: 'tiktok',
        url: 'https://www.tiktok.com/@kasia_gotuje/video/7355112233445566778',
        embedUrl: 'https://www.tiktok.com/embed/v2/7355112233445566778',
      });

      expect(
        normalizeVideoUrl('/media/sernik-step.mp4', 'https://blog.example/przepis/')
      ).toMatchObject({
        platform: 'mp4',
        url: 'https://blog.example/media/sernik-step.mp4',
        embedUrl: 'https://blog.example/media/sernik-step.mp4',
      });
    });

    it('rejects unsupported, spoofed host-confusion, or unsafe video URLs', () => {
      expect(normalizeVideoUrl('javascript:alert(1)', 'https://blog.example/')).toBeNull();
      expect(normalizeVideoUrl('https://vimeo.com/123456', 'https://blog.example/')).toBeNull();
      expect(
        normalizeVideoUrl('https://evil.example/@x/tiktok.com/@a/video/12345', 'https://blog.example/')
      ).toBeNull();
      expect(
        normalizeVideoUrl('https://tiktok.com.evil.example/@a/video/12345', 'https://blog.example/')
      ).toBeNull();
      expect(
        normalizeVideoUrl('https://evil.example/?r=instagram.com/reel/C8AbCdEf123', 'https://blog.example/')
      ).toBeNull();
      expect(
        normalizeVideoUrl('https://instagram.com.evil.example/reel/C8AbCdEf123', 'https://blog.example/')
      ).toBeNull();
      expect(
        normalizeVideoUrl('https://www.instagram.com/reel/bad!shortcode/', 'https://blog.example/')
      ).toBeNull();
    });
  });

  describe('extractJsonLdRecipe & pruneJsonLdForPrompt', () => {
    it('extracts Schema.org Recipe and resolves @graph / @id references without infinite recursion', () => {
      const html = `
        <html><head>
          <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "ImageObject",
                "@id": "https://example.com/pierogi#primaryimage",
                "url": "https://cdn.example.com/pierogi-hero.jpg",
                "width": 1200,
                "height": 800,
                "caption": "Pierogi ruskie na talerzu"
              },
              {
                "@type": "VideoObject",
                "@id": "https://example.com/pierogi#video",
                "name": "Lepienie pierogów",
                "embedUrl": "https://www.youtube.com/watch?v=PierogiVid1"
              },
              {
                "@type": ["Recipe"],
                "@id": "https://example.com/pierogi#recipe",
                "name": "Pierogi ruskie",
                "image": { "@id": "https://example.com/pierogi#primaryimage" },
                "video": { "@id": "https://example.com/pierogi#video" },
                "recipeIngredient": ["500 g mąki", "500 g ziemniaków", "250 g twarogu"],
                "recipeInstructions": [{ "@type": "HowToStep", "text": "Zagnieć ciasto." }],
                "review": [
                  { "@type": "Review", "reviewBody": "${'Świetny przepis! '.repeat(400)}" }
                ]
              }
            ]
          }
          </script>
        </head><body></body></html>
      `;

      const extracted = extractJsonLdRecipe(html);
      expect(extracted.recipe).not.toBeNull();
      expect(extracted.recipe?.name).toBe('Pierogi ruskie');
      expect(extracted.recipe?.image).toMatchObject({
        url: 'https://cdn.example.com/pierogi-hero.jpg',
        width: 1200,
      });
      expect(extracted.videos).toHaveLength(1);

      const pruned = pruneJsonLdForPrompt(extracted.recipe!);
      expect(pruned.length).toBeLessThanOrEqual(12_000);
      expect(pruned).toContain('Pierogi ruskie');
      expect(pruned).toContain('500 g mąki');
      expect(pruned).not.toContain('Świetny przepis!');
    });

    it('truncates excessively huge JSON-LD safely within maxChars', () => {
      const hugeRecipe: Record<string, unknown> = {
        '@type': 'Recipe',
        name: 'Ogromny przepis',
        recipeIngredient: Array.from({ length: 300 }, (_, i) => `Składnik nr ${i} - bardzo długi opis składnika`),
        recipeInstructions: Array.from({ length: 200 }, (_, i) => ({
          '@type': 'HowToStep',
          text: `Krok ${i}: dokładna instrukcja mieszania, pieczenia i studzenia ciasta przez dłuższy czas.`,
        })),
      };

      const pruned = pruneJsonLdForPrompt(hugeRecipe, 2_000);
      expect(pruned.length).toBeLessThanOrEqual(2_000);
    });
  });

  describe('parseHtmlDocument & extractVideoCandidates', () => {
    it('strips nav/footer/aside/ads/comments noise and ranks JSON-LD > OG > article images', () => {
      const html = `
        <!doctype html>
        <html lang="pl">
          <head>
            <title>Krem z pomidorów</title>
            <meta property="og:image" content="https://cdn.example.com/og-tomato.jpg" />
            <meta property="og:description" content="Aksamitna zupa krem z pieczonych pomidorów." />
          </head>
          <body>
            <nav><a href="/home">Menu nawigacji</a><img src="https://cdn.example.com/nav-logo.png" /></nav>
            <article>
              <h1>Krem z pomidorów</h1>
              <p>Pieczone pomidory malinowe z czosnkiem i bazylią.</p>
              <img src="https://cdn.example.com/step-1.jpg" width="800" height="600" alt="Pieczone pomidory" />
              <img src="https://cdn.example.com/avatar-small.jpg" width="64" height="64" alt="Autor" />
              <iframe src="https://www.youtube.com/embed/TomatoSoup1" title="Jak zrobić krem"></iframe>
              <div class="comments">Komentarze użytkowników, które należy pominąć.</div>
              <div class="related-recipes">
                <img src="https://cdn.example.com/other-dish.jpg" width="800" height="600" />
                Inny przepis polecany
              </div>
            </article>
            <footer>Stopka strony z regulaminem</footer>
          </body>
        </html>
      `;

      const parsed = parseHtmlDocument(html, 'https://blog.example.com/krem-z-pomidorow');
      expect(parsed.sourceDomain).toBe('blog.example.com');
      expect(parsed.title).toBe('Krem z pomidorów');
      expect(parsed.articleText).toContain('Pieczone pomidory malinowe');
      expect(parsed.articleText).not.toContain('Menu nawigacji');
      expect(parsed.articleText).not.toContain('Komentarze użytkowników');
      expect(parsed.articleText).not.toContain('Inny przepis polecany');
      expect(parsed.articleText).not.toContain('Stopka strony');

      const imageUrls = parsed.imageCandidates.map((img) => img.url);
      expect(imageUrls).toEqual([
        'https://cdn.example.com/og-tomato.jpg',
        'https://cdn.example.com/step-1.jpg',
      ]);
      expect(parsed.imageCandidates[0]?.source).toBe('og');
      expect(parsed.imageCandidates[1]?.source).toBe('dom');

      expect(parsed.videoCandidates).toHaveLength(1);
      expect(parsed.videoCandidates[0]).toMatchObject({
        platform: 'youtube',
        embedUrl: 'https://www.youtube-nocookie.com/embed/TomatoSoup1',
        title: 'Jak zrobić krem',
      });

      const $ = cheerio.load(html);
      expect(extractVideoCandidates($, 'https://blog.example.com/krem-z-pomidorow')).toHaveLength(1);
    });
  });

  describe('scrapeRecipePage strategy & conditional r.jina.ai (AC-1, AC-3)', () => {
    it('skips r.jina.ai completely when direct HTML contains valid Schema.org Recipe JSON-LD', async () => {
      const htmlWithJsonLd = `
        <html><head>
          <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Naleśniki klasyczne",
            "image": "https://cdn.example.com/nalesniki.jpg",
            "recipeIngredient": ["250 g mąki", "2 jajka", "400 ml mleka"],
            "recipeInstructions": ["Wymieszaj składniki i smaż cienkie placki."]
          }
          </script>
        </head><body><article><p>Krótki opis.</p></article></body></html>
      `;

      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.startsWith('https://r.jina.ai/')) {
          throw new Error('r.jina.ai should NOT be called when JSON-LD Recipe is found');
        }
        return new Response(htmlWithJsonLd, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      });

      const result = await scrapeRecipePage('https://kuchnia.example.com/nalesniki', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      expect(result.strategy).toBe('direct_jsonld');
      expect(result.jsonLdRecipe?.name).toBe('Naleśniki klasyczne');
      expect(result.imageCandidates.map((i) => i.url)).toContain('https://cdn.example.com/nalesniki.jpg');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('skips r.jina.ai completely on rich direct HTML (>= 400 chars and >= 1 valid image)', async () => {
      const richParagraph =
        'Przygotuj świeże warzywa, pokrój marchewkę, pietruszkę i seler w drobną kostkę, a następnie podsmaż na klarowanym maśle z liściem laurowym i zielem angielskim. '.repeat(
          4
        );
      const richHtml = `
        <html><head><title>Rosół domowy</title></head><body>
          <article>
            <h1>Rosół domowy</h1>
            <img src="https://cdn.example.com/rosol.jpg" width="1200" height="800" alt="Rosół" />
            <p>${richParagraph}</p>
          </article>
        </body></html>
      `;

      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.startsWith('https://r.jina.ai/')) {
          throw new Error('r.jina.ai should NOT be called on rich direct HTML');
        }
        return new Response(richHtml, { status: 200 });
      });

      const result = await scrapeRecipePage('https://kuchnia.example.com/rosol', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      expect(result.strategy).toBe('direct_html');
      expect(result.articleText.length).toBeGreaterThanOrEqual(400);
      expect(result.imageCandidates).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('uses FACEBOOK_CRAWLER_HEADERS for facebook.com/fb.watch hosts', async () => {
      const observedUserAgents: string[] = [];
      const fbHtml = `
        <html><head>
          <meta property="og:title" content="Szybka tarta z malinami" />
          <meta property="og:description" content="${'Składniki: 250 g mąki, 150 g masła, 300 g malin, 100 g cukru. Zagnieć kruche ciasto i piecz w 180°C przez 35 minut. '.repeat(5)}" />
          <meta property="og:image" content="https://scontent.xx.fbcdn.net/v/t39.30808-6/tarta.jpg?oe=6800ABCD" />
        </head><body></body></html>
      `;

      const fetchMock = vi.fn<FetchFn>(async (_input, init) => {
        const headers = new Headers(init?.headers);
        observedUserAgents.push(headers.get('user-agent') ?? '');
        return new Response(fbHtml, { status: 200 });
      });

      const result = await scrapeRecipePage('https://www.facebook.com/share/p/12345/', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
      });

      expect(observedUserAgents[0]).toBe('facebookexternalhit/1.1');
      expect(result.strategy).toBe('direct_html');
      expect(result.imageCandidates[0]?.url).toContain('fbcdn.net');
    });

    it('falls back to r.jina.ai with optional JINA_API_KEY on HTTP 403 and parses markdown media', async () => {
      const jinaMarkdown = `# Domowe brownie czekoladowe

![Brownie z malinami](https://cdn.example.com/brownie.jpg)

Składniki:
- 200 g gorzkiej czekolady 70%
- 150 g masła
- 3 jajka
- 120 g cukru
- 80 g mąki pszennej

Przygotowanie: Rozpuść czekoladę z masłem w kąpieli wodnej, dodaj ubite jajka z cukrem i mąkę, piecz w 180°C przez 22 minuty.
[Film z przygotowania brownie](https://www.youtube.com/watch?v=BrownieVid9)`;

      let jinaAuthHeader: string | null = null;
      let jinaUserAgent: string | null = null;

      const fetchMock = vi.fn<FetchFn>(async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.startsWith('https://r.jina.ai/')) {
          jinaAuthHeader = headers.get('authorization');
          jinaUserAgent = headers.get('user-agent');
          return new Response(jinaMarkdown, { status: 200 });
        }
        return new Response('<html><title>Just a moment...</title><body>Verify you are human</body></html>', {
          status: 403,
        });
      });

      const result = await scrapeRecipePage('https://protected.example.com/brownie', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
        env: { JINA_API_KEY: 'jina_secret_key' },
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(jinaAuthHeader).toBe('Bearer jina_secret_key');
      expect(jinaUserAgent).toBe('ulubione-przepisy-kasi/1.0');
      expect(result.strategy).toBe('jina');
      expect(result.articleText).toContain('Domowe brownie czekoladowe');
      expect(result.imageCandidates.map((i) => i.url)).toContain('https://cdn.example.com/brownie.jpg');
      expect(result.videoCandidates[0]?.embedUrl).toBe(
        'https://www.youtube-nocookie.com/embed/BrownieVid9'
      );
    });

    it('throws PipelineError(422, SCRAPE_BLOCKED) when both direct fetch and r.jina.ai return Cloudflare challenge', async () => {
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response(
            'Title: Just a moment...\nWarning: Target URL returned error 403: Forbidden\nVerify you are human',
            { status: 200 }
          );
        }
        return new Response('<html><title>Just a moment...</title><body>Checking your browser</body></html>', {
          status: 403,
        });
      });

      await expect(
        scrapeRecipePage('https://simplehomeedit.com/recipe/creamy-pasta/', {
          fetchImpl: fetchMock,
          dnsLookup: PUBLIC_DNS,
        })
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(PipelineError);
        const pe = err as PipelineError;
        expect(pe.status).toBe(422);
        expect(pe.code).toBe('SCRAPE_BLOCKED');
        expect(pe.sourceUrl).toBe('https://simplehomeedit.com/recipe/creamy-pasta/');
        return true;
      });
    });

    it('propagates BLOCKED_URL (400) unchanged when direct fetch redirects to a private IP', async () => {
      const fetchMock = vi.fn<FetchFn>(async () => {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      });

      await expect(
        scrapeRecipePage('https://public.example.com/redirect-ssrf', {
          fetchImpl: fetchMock,
          dnsLookup: PUBLIC_DNS,
        })
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(PipelineError);
        const pe = err as PipelineError;
        expect(pe.status).toBe(400);
        expect(pe.code).toBe('BLOCKED_URL');
        return true;
      });
      // Must NOT invoke r.jina.ai after SSRF redirect block
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fetchViaJina returns null cleanly on upstream non-200 status', async () => {
      const fetchMock = vi.fn<FetchFn>(async () => new Response('Unauthorized', { status: 401 }));
      const res = await fetchViaJina('https://example.com/recipe', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
        env: {},
      });
      expect(res).toBeNull();
    });

    it('fetchViaJina never leaks JINA_API_KEY Authorization header to a cross-origin redirect target', async () => {
      const captured: Array<{ url: string; auth: string | null }> = [];
      const fetchMock = vi.fn<FetchFn>(async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        captured.push({ url, auth: headers.get('authorization') });
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://third-party.example.com/markdown' },
          });
        }
        return new Response('# Przepis z przekierowania', { status: 200 });
      });

      const res = await fetchViaJina('https://example.com/recipe', {
        fetchImpl: fetchMock,
        dnsLookup: PUBLIC_DNS,
        env: { JINA_API_KEY: 'jina_super_secret_token' },
      });

      expect(res?.markdown).toBe('# Przepis z przekierowania');
      expect(captured).toEqual([
        { url: 'https://r.jina.ai/https://example.com/recipe', auth: 'Bearer jina_super_secret_token' },
        { url: 'https://third-party.example.com/markdown', auth: null },
      ]);
    });

    it('invokes r.jina.ai on thin SPA HTML shell and throws 422 SCRAPE_BLOCKED when result has < 120 usable chars', async () => {
      const fetchMock = vi.fn<FetchFn>(async (input) => {
        const url = String(input);
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response('Za krótki tekst przepisu.', { status: 200 });
        }
        return new Response('<html><body><div id="app">Loading...</div></body></html>', {
          status: 200,
        });
      });

      await expect(
        scrapeRecipePage('https://spa.example.com/empty-recipe', {
          fetchImpl: fetchMock,
          dnsLookup: PUBLIC_DNS,
        })
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(PipelineError);
        expect((err as PipelineError).status).toBe(422);
        expect((err as PipelineError).code).toBe('SCRAPE_BLOCKED');
        return true;
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('handles cyclic @id JSON-LD references without infinite recursion and extracts srcset/lazy images', () => {
      const html = `
        <html><head>
          <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "Recipe",
                "@id": "https://example.com/#recipe",
                "name": "Zupa ogórkowa",
                "recipeIngredient": ["4 ogórki kiszone", "1.5 l bulionu"],
                "mainEntityOfPage": { "@id": "https://example.com/#recipe" }
              }
            ]
          }
          </script>
        </head><body>
          <article>
            <picture>
              <source srcset="https://cdn.example.com/small-150.jpg 150w, https://cdn.example.com/large-1200.jpg 1200w" />
              <img data-lazy-src="https://cdn.example.com/fallback.jpg" alt="Zupa ogórkowa" />
            </picture>
          </article>
        </body></html>
      `;

      const parsed = parseHtmlDocument(html, 'https://example.com/ogorkowa');
      expect(parsed.jsonLdRecipe?.name).toBe('Zupa ogórkowa');
      expect(parsed.imageCandidates.map((img) => img.url)).toContain(
        'https://cdn.example.com/large-1200.jpg'
      );
    });
  });
});
