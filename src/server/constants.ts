import { TRACKING_QUERY_PARAMS } from '../utils/urlCleaner.js';

export { TRACKING_QUERY_PARAMS };

export const CATEGORY_NAMES = [
  'Śniadania',
  'Zupy',
  'Dania główne',
  'Sałatki i przekąski',
  'Desery i wypieki',
  'Napoje i dodatki',
] as const;

export const DIFFICULTY_LEVELS = ['Łatwy', 'Średni', 'Wymagający'] as const;

export const VIDEO_PLATFORMS = ['youtube', 'instagram', 'tiktok', 'mp4'] as const;

export const GITHUB_REPO = {
  owner: 'phxphoenix',
  repo: 'Ulubione-przepisy-Kasi',
  branch: 'main',
  recipesDirPath: 'src/content/recipes',
  imagesDirPath: 'public/images/recipes',
  publicBaseUrl: 'https://ulubione-przepisy-kasi.vercel.app',
  apiBaseUrl: 'https://api.github.com',
  apiVersion: '2022-11-28',
} as const;

export const DEFAULT_ALLOWED_GITHUB_USERS = ['phxphoenix'] as const;

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://ulubione-przepisy-kasi.vercel.app',
  'https://phxphoenix.github.io',
] as const;

export const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export const DEFAULT_AI_CONFIG = {
  aiGatewayUrl: 'https://ai-gateway.vercel.sh/v1/chat/completions',
  aiGatewayModel: 'google/gemini-2.5-flash',
  openRouterUrl: 'https://openrouter.ai/api/v1/chat/completions',
  openRouterModels:
    'google/gemma-4-26b-a4b-it:free,google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free,openrouter/free',
  groqUrl: 'https://api.groq.com/openai/v1/chat/completions',
  groqModel: 'llama-3.3-70b-versatile',
  geminiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  geminiModel: 'gemini-2.5-flash',
} as const;

export const TIMEOUTS = {
  authMs: 5_000,
  directFetchMs: 8_000,
  jinaFetchMs: 10_000,
  aiGatewayMs: 15_000,
  openRouterMs: 15_000,
  groqMs: 12_000,
  geminiMs: 15_000,
  imageProbeMs: 4_000,
  imageDownloadMs: 6_000,
  imageFallbackSearchMs: 5_000,
  githubApiMs: 10_000,
  pipelineBudgetMs: 50_000,
  postAiReserveMs: 8_000,
  minAiAttemptMs: 3_000,
} as const;

export const LIMITS = {
  maxRequestBodyBytes: 64 * 1024,
  minRecipeTextChars: 30,
  maxRecipeTextChars: 30_000,
  maxHtmlBytes: 2 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  imageProbeRangeBytes: 65_536,
  maxImageCandidatesToProbe: 6,
  minImageDimensionPx: 200,
  minImageBytes: 5_000,
  maxRedirects: 5,
  maxSlugLength: 80,
  minRichHtmlChars: 400,
  minUsableScrapeChars: 120,
  maxJsonLdPromptChars: 12_000,
  maxHtmlPromptChars: 18_000,
  maxGroqPromptChars: 8_000,
} as const;

export const JINA_USER_AGENT = 'ulubione-przepisy-kasi/1.0';
export const WIKIMEDIA_USER_AGENT =
  'ulubione-przepisy-kasi/1.0 (https://github.com/phxphoenix/Ulubione-przepisy-Kasi)';

export const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
  'Cache-Control': 'no-cache',
};

export const FACEBOOK_CRAWLER_HEADERS: Record<string, string> = {
  'User-Agent': 'facebookexternalhit/1.1',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
};

export const NOISE_ANCESTOR_TAGS = new Set(['nav', 'footer', 'aside']);

export const NOISE_ATTR_RE =
  /(?:^|[\s_-])(sidebar|comment|comments|avatar|gravatar|author-bio|author-box|author-card|author-widget|related-posts|related-recipes|related-videos|more-recipes|recommended-posts|recommended-recipes|newsletter|social-share|share-buttons|social-feed|social-widget|social-links|social-icons|social-bar|follow-us|sbi|sb[-_]?instagram|instagram[-_]?(?:feed|gallery|widget|grid)|widget|cookie|popup|modal|advert|advertisement|ad-container|sponsored|promo-banner)(?:$|[\s_-])/i;

export const IMAGE_NOISE_PATH_RE =
  /(?:^|[/_\-.])(avatar|gravatar|emoji|smilies|favicon|spinner|loader|spacer|pixel|blank|placeholder|doubleclick|googlesyndication|adservice|adsystem|taboola|outbrain|wp-includes|rsrc\.php|icons?|logos?|sprites?|hads-[a-z0-9-]+)(?:$|[/_\-.])/i;

export const IMAGE_NOISE_TOKEN_RE =
  /(?:^|[/_\-\s.])(logos?|icons?|fblogo|badge|ads|advert|pin-it|share|placeholder|sprite|blank|login|signup|watermark)(?:$|[/_\-\s.])/i;

export const SOCIAL_UI_IMAGE_URL_RE =
  /(?:static\.xx\.fbcdn\.net\/rsrc\.php|static\.cdninstagram\.com\/rsrc\.php|(?:^|[/.])facebook\.com\/images\/|scontent[^/]*\.fbcdn\.net\/hads-)/i;

export const EPHEMERAL_IMAGE_HOST_RE =
  /(?:fbcdn\.net|cdninstagram\.com|tiktokcdn(?:-us|-eu)?\.com)/i;

export const EPHEMERAL_QUERY_PARAMS = new Set(['oe', 'x-expires']);

export const FACEBOOK_HOST_RE =
  /^(?:[a-z0-9-]+\.)?(?:facebook\.com|fb\.com|fb\.watch)$/i;

export const CHALLENGE_TEXT_PATTERNS: readonly RegExp[] = [
  /just a moment\.\.\./i,
  /verify you are human/i,
  /checking your browser before accessing/i,
  /enable javascript and cookies to continue/i,
  /attention required!\s*\|\s*cloudflare/i,
  /cf-browser-verification/i,
  /sorry,\s*you have been blocked/i,
  /pardon our interruption/i,
  /access to this page has been denied/i,
];

export const SYSTEM_INSTRUCTION = `Jesteś redaktorem książki kucharskiej "Ulubione przepisy Kasi".

Twoim zadaniem jest przekształcenie dostarczonych danych przepisu (ze strony internetowej lub wklejonego tekstu) w kompletny, dopracowany, gotowy do gotowania przepis w formacie JSON zgodnym ze schematem.

Zasady redakcyjne (PRZESTRZEGAJ ICH BEZWZGLĘDNIE):
1. Język: Twórz treść wyłącznie w języku polskim (z poprawnymi polskimi znakami diakrytycznymi i naturalnym słownictwem kulinarnym). Jeśli źródło jest w innym języku, przetłumacz w całości tytuł, podsumowanie, tagi, nazwy grup i składników, notatki, kroki przygotowania, wskazówki oraz podpisy zdjęć.
2. Jednostki metryczne: Przelicz jednostki imperialne i anglosaskie na system metryczny oraz polskie miary kuchenne:
   - płyny: cups / fl oz -> ml lub szklanki (1 cup = 240 ml, 1 fl oz = 30 ml),
   - masa: oz -> g (1 oz ≈ 28 g), lb -> g lub kg (1 lb ≈ 450 g),
   - miary kuchenne: tbsp -> łyżki, tsp -> łyżeczki,
   - wymiary: inch -> cm (1 inch ≈ 2,5 cm),
   - temperatury: °F -> °C zaokrąglone do pełnych 5°C (np. 350°F -> 180°C, 400°F -> 200°C).
   Dla składników zawsze podawaj wartość liczbową w "amount" (ułamki zapisz dziesiętnie, np. 0.5 zamiast 1/2), aby działał przelicznik porcji. Jedynie dla pozycji bez ilości liczbowej (np. "sól do smaku") ustaw "amount" na null.
3. Zero dygresji: Usuń wstępy blogowe, anegdoty, reklamy i dygresje — zostaw wyłącznie czystą esencję kulinarną.
4. Kategoria: Przypisz przepis dokładnie do jednej z 6 dozwolonych kategorii:
   "Śniadania", "Zupy", "Dania główne", "Sałatki i przekąski", "Desery i wypieki", "Napoje i dodatki".
5. Poziom trudności: Wybierz dokładnie jedną wartość: "Łatwy", "Średni" lub "Wymagający".
6. Kroki przygotowania: Rozpisz kroki przejrzyście, numerując kolejno od 1. Nadaj każdemu krokowi zwięzły tytuł, konkretną instrukcję i opcjonalną wskazówkę "tip".
7. Zdjęcia i wyszukiwanie zastępcze:
   - Jeśli w danych wejściowych podano kandydatów zdjęć, wybierz najlepsze zdjęcie główne potrawy ("isMain": true — dokładnie jedno) oraz opcjonalnie 1–5 zdjęć dodatkowych ("isMain": false) z polskim podpisem "caption". Pole "imageSearchQueries" pozostaw puste [].
   - Jeśli brak kandydatów zdjęć (np. wklejony tekst), pozostaw "images": [], a w "imageSearchQueries" podaj 3–4 zwięzłe zapytania po polsku i angielsku dopasowane do nazwy potrawy.
   NIGDY nie wymyślaj adresów URL grafik ani wideo — korzystaj wyłącznie z kandydatów z danych wejściowych.
8. Format odpowiedzi: Zwróć WYŁĄCZNIE poprawny obiekt JSON bez komentarzy i bez dodatkowego tekstu poza JSON.`;
