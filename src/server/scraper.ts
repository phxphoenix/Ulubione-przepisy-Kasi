import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import {
  BROWSER_HEADERS,
  CHALLENGE_TEXT_PATTERNS,
  FACEBOOK_CRAWLER_HEADERS,
  FACEBOOK_HOST_RE,
  JINA_USER_AGENT,
  LIMITS,
  NOISE_ANCESTOR_TAGS,
  NOISE_ATTR_RE,
  TIMEOUTS,
} from './constants.js';
import { isValidImageCandidate } from './images.js';
import { logInfo } from './logger.js';
import { readResponseTextWithLimit, safeFetch } from './security.js';
import {
  PipelineError,
  type DnsLookupFn,
  type FetchFn,
  type ImageCandidate,
  type ScrapedPageData,
  type VideoCandidate,
} from './types.js';

export interface ExtractedJsonLdResult {
  recipe: Record<string, unknown> | null;
  recipes: Record<string, unknown>[];
  videos: Record<string, unknown>[];
}

export interface ParsedHtmlDocument extends ScrapedPageData {
  pageTitle: string;
  languageHint?: string;
}

export interface JinaFetchResult {
  markdown: string;
  imageCandidates: ImageCandidate[];
  videoCandidates: VideoCandidate[];
}

export interface ScrapeOptions {
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
  env?: NodeJS.ProcessEnv;
  directTimeoutMs?: number;
  jinaTimeoutMs?: number;
}

const CHALLENGE_TITLE_MARKERS = new Set([
  'just a moment...',
  'attention required! | cloudflare',
  '403 forbidden',
  'access denied',
  'checking your browser...',
  'ddos-guard',
  'robot or human?',
]);

const EXTRA_CHALLENGE_BODY_MARKERS = [
  'warning: target url returned error',
  'performing security verification',
];

const HIGH_TRUST_VIDEO_SOURCES = new Set([
  'jsonld_recipe',
  'jsonld_graph',
  'iframe',
  'video-tag',
  'video-source',
  'instagram-blockquote',
  'tiktok-blockquote',
]);

const GENERIC_VIDEO_LINK_TEXT_RE =
  /^(?:instagram|tiktok|youtube|youtu\.be|reel|reels|video|wideo|play(?:\s+video)?|watch(?:\s+(?:now|here|video|on\s+\w+))?|view(?:\s+(?:post|reel|video|on\s+\w+))?|follow(?:\s+us)?|obserwuj|zobacz|kliknij(?:\s+tutaj)?|link)$/i;

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const INSTAGRAM_PATH_RE = /^\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i;
const TIKTOK_PATH_RE =
  /^\/(?:(@[A-Za-z0-9._-]+\/video)|embed(?:\/v2)?|player\/v1)\/(\d+)(?:\/|$)/i;

function isSubdomainOrExactHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

const MARKDOWN_IMAGE_LINK_RE = /\[!\[[^\]]*\]\([^)]+\)\]\((https?:\/\/[^\s)]+)\)/g;
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;
const MARKDOWN_TEXT_LINK_RE = /(?<!!)\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const RAW_URL_RE = /https?:\/\/[^\s<>"'()[\]]+/g;

const PRUNED_BULKY_JSONLD_KEYS = new Set([
  'review',
  'reviews',
  'aggregateRating',
  'potentialAction',
  'mainEntityOfPage',
  'publisher',
  'comment',
  'comments',
  'interactionStatistic',
  'breadcrumb',
]);

function stripOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeAbsoluteUrl(
  rawUrl: string | undefined | null,
  baseUrl: string
): string | null {
  if (!rawUrl) {
    return null;
  }
  const candidate = rawUrl.trim();
  if (!candidate) {
    return null;
  }
  const lower = candidate.toLowerCase();
  if (
    lower.startsWith('data:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('tel:') ||
    lower.startsWith('#')
  ) {
    return null;
  }
  try {
    const resolved = new URL(candidate, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function extractSourceDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}

function isFacebookHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return FACEBOOK_HOST_RE.test(host);
  } catch {
    return false;
  }
}

function parsePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
  }
  const text = String(value).trim().toLowerCase();
  if (!text || text.includes('%') || text === 'auto') {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/.exec(text);
  if (!match) {
    return null;
  }
  const parsed = Math.trunc(Number(match[1]));
  return parsed > 0 ? parsed : null;
}

/**
 * Detects anti-bot challenge pages (Cloudflare, WAF, 403 error shells) instead of recipe text.
 */
export function isChallengeOrErrorText(text: string, title = ''): boolean {
  const loweredTitle = title.trim().toLowerCase();
  if (loweredTitle && CHALLENGE_TITLE_MARKERS.has(loweredTitle)) {
    return true;
  }

  const stripped = text.trim();
  if (!stripped) {
    return true;
  }

  const lowered = stripped.toLowerCase();
  if (stripped.length < 2_500) {
    if (CHALLENGE_TEXT_PATTERNS.some((pattern) => pattern.test(stripped))) {
      return true;
    }
    if (EXTRA_CHALLENGE_BODY_MARKERS.some((marker) => lowered.includes(marker))) {
      return true;
    }
  }

  if (stripped.length < 800 && lowered.includes('access denied')) {
    return true;
  }

  return false;
}

/**
 * Normalizes YouTube/Shorts, Instagram, TikTok, and direct MP4 URLs into safe embed objects.
 */
export function normalizeVideoUrl(
  rawUrl: string,
  baseUrl: string,
  options: { title?: string; source?: string } = {}
): VideoCandidate | null {
  const absUrl = normalizeAbsoluteUrl(rawUrl, baseUrl);
  if (!absUrl) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(absUrl);
  } catch {
    return null;
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const host = rawHost.replace(/^www\./, '');
  const pathname = parsed.pathname;
  const title = stripOrUndefined(options.title);
  const source = options.source ?? '';

  // YouTube & Shorts
  if (
    host === 'youtu.be' ||
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    let videoId: string | null = null;
    const isShort = pathname.toLowerCase().includes('/shorts/');
    const segments = pathname.split('/').filter(Boolean);

    if (host === 'youtu.be' && segments[0]) {
      videoId = segments[0];
    } else {
      const vParam = parsed.searchParams.get('v');
      if (vParam) {
        videoId = vParam;
      } else if (
        segments.length >= 2 &&
        ['embed', 'shorts', 'live', 'v'].includes(segments[0]!.toLowerCase())
      ) {
        videoId = segments[1]!;
      }
    }

    if (
      videoId &&
      YOUTUBE_ID_RE.test(videoId) &&
      videoId.toLowerCase() !== 'videoseries'
    ) {
      const canonicalUrl = isShort
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`;
      return {
        url: canonicalUrl,
        platform: 'youtube',
        embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
        ...(title ? { title } : {}),
        source,
      };
    }
    return null;
  }

  // Instagram
  if (isSubdomainOrExactHost(rawHost, 'instagram.com')) {
    const igMatch = INSTAGRAM_PATH_RE.exec(pathname);
    if (igMatch) {
      const rawKind = igMatch[1]!.toLowerCase();
      const shortcode = igMatch[2]!;
      const kind = rawKind === 'reels' ? 'reel' : rawKind;
      return {
        url: `https://www.instagram.com/${kind}/${shortcode}/`,
        platform: 'instagram',
        embedUrl: `https://www.instagram.com/${kind}/${shortcode}/embed`,
        ...(title ? { title } : {}),
        source,
      };
    }
    return null;
  }

  // TikTok
  if (isSubdomainOrExactHost(rawHost, 'tiktok.com')) {
    const ttMatch = TIKTOK_PATH_RE.exec(pathname);
    if (ttMatch) {
      const userVideoPrefix = ttMatch[1];
      const videoId = ttMatch[2]!;
      const canonicalUrl = userVideoPrefix
        ? `https://www.tiktok.com/${userVideoPrefix}/${videoId}`
        : `https://www.tiktok.com/embed/v2/${videoId}`;
      return {
        url: canonicalUrl,
        platform: 'tiktok',
        embedUrl: `https://www.tiktok.com/embed/v2/${videoId}`,
        ...(title ? { title } : {}),
        source,
      };
    }
    return null;
  }

  // Direct MP4
  if (pathname.toLowerCase().endsWith('.mp4')) {
    return {
      url: absUrl,
      platform: 'mp4',
      embedUrl: absUrl,
      ...(title ? { title } : {}),
      source,
    };
  }

  return null;
}

function isSchemaType(typeValue: unknown, targetLower: string): boolean {
  if (typeof typeValue === 'string') {
    const lastSegment = typeValue.split('/').pop()?.toLowerCase() ?? '';
    return lastSegment === targetLower;
  }
  if (Array.isArray(typeValue)) {
    return typeValue.some((item) => isSchemaType(item, targetLower));
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function indexJsonLdIds(
  node: unknown,
  idMap: Map<string, Record<string, unknown>>
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      indexJsonLdIds(item, idMap);
    }
    return;
  }
  if (!isPlainRecord(node)) {
    return;
  }
  const nodeId = stripOrUndefined(node['@id']);
  if (nodeId && Object.keys(node).length > 1) {
    idMap.set(nodeId, node);
  }
  for (const val of Object.values(node)) {
    indexJsonLdIds(val, idMap);
  }
}

function resolveJsonLdRefs(
  node: unknown,
  idMap: Map<string, Record<string, unknown>>,
  depth = 0,
  seen: Set<string> = new Set()
): unknown {
  if (depth > 6) {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => resolveJsonLdRefs(item, idMap, depth + 1, seen));
  }
  if (!isPlainRecord(node)) {
    return node;
  }

  const keys = Object.keys(node);
  if (keys.length === 1 && keys[0] === '@id' && typeof node['@id'] === 'string') {
    const refId = node['@id'].trim();
    const target = idMap.get(refId);
    if (target && !seen.has(refId)) {
      const nextSeen = new Set(seen);
      nextSeen.add(refId);
      return resolveJsonLdRefs(target, idMap, depth + 1, nextSeen);
    }
  }

  const resolved: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    resolved[key] = resolveJsonLdRefs(val, idMap, depth + 1, seen);
  }
  return resolved;
}

function collectJsonLdNodes(
  node: unknown,
  recipes: Record<string, unknown>[],
  videos: Record<string, unknown>[],
  seenRecipeIds: Set<string> = new Set(),
  seenVideoIds: Set<string> = new Set()
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsonLdNodes(item, recipes, videos, seenRecipeIds, seenVideoIds);
    }
    return;
  }
  if (!isPlainRecord(node)) {
    return;
  }

  const nodeType = node['@type'];
  const nodeId = stripOrUndefined(node['@id']);

  if (isSchemaType(nodeType, 'recipe')) {
    if (!nodeId || !seenRecipeIds.has(nodeId)) {
      if (nodeId) seenRecipeIds.add(nodeId);
      recipes.push(node);
    }
  } else if (isSchemaType(nodeType, 'videoobject')) {
    if (!nodeId || !seenVideoIds.has(nodeId)) {
      if (nodeId) seenVideoIds.add(nodeId);
      videos.push(node);
    }
  }

  for (const [key, val] of Object.entries(node)) {
    if (key !== '@context') {
      collectJsonLdNodes(val, recipes, videos, seenRecipeIds, seenVideoIds);
    }
  }
}

function parseJsonLdScriptBlocks($: cheerio.CheerioAPI): unknown[] {
  const blocks: unknown[] = [];
  $('script').each((_, el) => {
    const typeAttr = ($(el).attr('type') ?? '').toLowerCase();
    if (!typeAttr.includes('application/ld+json')) {
      return;
    }
    let raw = ($(el).text() ?? '').trim();
    if (!raw) {
      return;
    }
    raw = raw.replace(/^\s*<!--|--!?>\s*$/g, '').trim();
    try {
      blocks.push(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON-LD script blocks
    }
  });
  return blocks;
}

function scoreJsonLdRecipeCompleteness(recipe: Record<string, unknown>): number {
  let score = 0;
  if (stripOrUndefined(recipe.name)) score += 2;
  if (recipe.recipeIngredient || recipe.ingredients) score += 4;
  if (recipe.recipeInstructions) score += 4;
  if (recipe.image) score += 1;
  return score;
}

function isUsableJsonLdRecipe(recipe: Record<string, unknown> | null): boolean {
  if (!recipe) {
    return false;
  }
  const hasIngredients =
    Array.isArray(recipe.recipeIngredient)
      ? recipe.recipeIngredient.length > 0
      : Array.isArray(recipe.ingredients)
        ? recipe.ingredients.length > 0
        : typeof recipe.recipeIngredient === 'string' &&
          recipe.recipeIngredient.trim().length > 0;

  const hasInstructions =
    Array.isArray(recipe.recipeInstructions)
      ? recipe.recipeInstructions.length > 0
      : typeof recipe.recipeInstructions === 'string' &&
        recipe.recipeInstructions.trim().length > 0;

  return hasIngredients || hasInstructions;
}

/**
 * Extracts Schema.org `Recipe` and `VideoObject` nodes from an HTML string or parsed JSON-LD blocks,
 * resolving `@graph` and `@id` references safely.
 */
export function extractJsonLdRecipe(
  input: string | unknown | unknown[]
): ExtractedJsonLdResult {
  let rawBlocks: unknown[];
  if (typeof input === 'string') {
    const $ = cheerio.load(input);
    rawBlocks = parseJsonLdScriptBlocks($);
  } else if (Array.isArray(input)) {
    rawBlocks = input;
  } else if (input && typeof input === 'object') {
    rawBlocks = [input];
  } else {
    rawBlocks = [];
  }

  const idMap = new Map<string, Record<string, unknown>>();
  for (const block of rawBlocks) {
    indexJsonLdIds(block, idMap);
  }

  const recipes: Record<string, unknown>[] = [];
  const videos: Record<string, unknown>[] = [];
  const seenRecipeIds = new Set<string>();
  const seenVideoIds = new Set<string>();

  for (const block of rawBlocks) {
    const resolved = resolveJsonLdRefs(block, idMap);
    collectJsonLdNodes(resolved, recipes, videos, seenRecipeIds, seenVideoIds);
  }

  let primaryRecipe: Record<string, unknown> | null = null;
  let bestScore = -1;
  for (const candidate of recipes) {
    const score = scoreJsonLdRecipeCompleteness(candidate);
    if (score > bestScore) {
      bestScore = score;
      primaryRecipe = candidate;
    }
  }

  return {
    recipe: primaryRecipe,
    recipes,
    videos,
  };
}

/**
 * Prunes bulky non-recipe JSON-LD fields (reviews, ratings, publisher) and enforces <= maxChars.
 */
export function pruneJsonLdForPrompt(
  recipe: Record<string, unknown>,
  maxChars: number = LIMITS.maxJsonLdPromptChars
): string {
  const pruned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(recipe)) {
    if (PRUNED_BULKY_JSONLD_KEYS.has(key) || key === '@context') {
      continue;
    }
    pruned[key] = val;
  }

  let serialized = JSON.stringify(pruned);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  const droppableKeys = [
    'nutrition',
    'keywords',
    'author',
    'video',
    'image',
    'description',
    'datePublished',
    'dateModified',
    '@id',
  ];

  for (const key of droppableKeys) {
    if (key in pruned) {
      delete pruned[key];
      serialized = JSON.stringify(pruned);
      if (serialized.length <= maxChars) {
        return serialized;
      }
    }
  }

  return serialized.slice(0, maxChars);
}

function extractImagesFromJsonLdField(
  field: unknown,
  baseUrl: string,
  out: ImageCandidate[]
): void {
  if (typeof field === 'string') {
    const abs = normalizeAbsoluteUrl(field, baseUrl);
    if (abs && isValidImageCandidate(abs)) {
      out.push({ url: abs, source: 'jsonld', score: 100 });
    }
    return;
  }

  if (Array.isArray(field)) {
    for (const item of field) {
      extractImagesFromJsonLdField(item, baseUrl, out);
    }
    return;
  }

  if (isPlainRecord(field)) {
    let rawUrl = field.url ?? field.contentUrl;
    if (Array.isArray(rawUrl) && rawUrl.length > 0) {
      rawUrl = rawUrl[0];
    }
    if (typeof rawUrl === 'string') {
      const abs = normalizeAbsoluteUrl(rawUrl, baseUrl);
      const width = parsePositiveInt(field.width);
      const height = parsePositiveInt(field.height);
      const caption = stripOrUndefined(field.caption) ?? stripOrUndefined(field.name);
      if (abs && isValidImageCandidate(abs, { width, height, alt: caption })) {
        out.push({
          url: abs,
          source: 'jsonld',
          ...(caption ? { alt: caption } : {}),
          score: 100,
        });
      }
    }
  }
}

function extractVideosFromJsonLdObj(
  videoObj: unknown,
  baseUrl: string,
  source: string,
  out: VideoCandidate[]
): void {
  if (Array.isArray(videoObj)) {
    for (const item of videoObj) {
      extractVideosFromJsonLdObj(item, baseUrl, source, out);
    }
    return;
  }

  if (typeof videoObj === 'string') {
    const cand = normalizeVideoUrl(videoObj, baseUrl, { source });
    if (cand) {
      out.push(cand);
    }
    return;
  }

  if (isPlainRecord(videoObj)) {
    const title =
      stripOrUndefined(videoObj.name) ?? stripOrUndefined(videoObj.description);
    for (const key of ['embedUrl', 'contentUrl', 'url'] as const) {
      const raw = videoObj[key];
      if (typeof raw === 'string') {
        const cand = normalizeVideoUrl(raw, baseUrl, { title, source });
        if (cand) {
          out.push(cand);
        }
      }
    }
  }
}

function isElementNode(node: AnyNode | null | undefined): node is Element {
  return Boolean(node && node.type === 'tag');
}

function isNoiseElement(el: Element): boolean {
  const tagName = el.tagName.toLowerCase();
  if (NOISE_ANCESTOR_TAGS.has(tagName)) {
    return true;
  }
  const classAttr = el.attribs?.class ?? '';
  const idAttr = el.attribs?.id ?? '';
  const combined = `${classAttr} ${idAttr}`.trim();
  return Boolean(combined && NOISE_ATTR_RE.test(combined));
}

function hasNoiseAncestor(el: Element, root: Element | null): boolean {
  let current = el.parent;
  while (current && current !== root) {
    if (isElementNode(current)) {
      const tag = current.tagName.toLowerCase();
      if (NOISE_ANCESTOR_TAGS.has(tag)) {
        return true;
      }
      if (
        tag === 'header' &&
        root &&
        root.tagName.toLowerCase() !== 'article' &&
        root.tagName.toLowerCase() !== 'main'
      ) {
        return true;
      }
      if (isNoiseElement(current)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function findArticleRoot($: cheerio.CheerioAPI): Element | null {
  const selectors = [
    'article',
    'main',
    "[role='main']",
    '.entry-content',
    '.post-content',
    '.recipe-content',
    '.wprm-recipe-container',
    '.tasty-recipes',
    '#content',
  ];

  let fallbackCandidate: Element | null = null;

  for (const selector of selectors) {
    let bestForSelector: Element | null = null;
    let bestLen = 0;

    $(selector).each((_, node) => {
      if (!isElementNode(node)) {
        return;
      }
      if (isNoiseElement(node) || hasNoiseAncestor(node, null)) {
        return;
      }
      const len = $(node).text().replace(/\s+/g, ' ').trim().length;
      if (len > bestLen) {
        bestLen = len;
        bestForSelector = node;
      }
    });

    if (bestForSelector) {
      if (bestLen >= 250) {
        return bestForSelector;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = bestForSelector;
      }
    }
  }

  if (fallbackCandidate) {
    return fallbackCandidate;
  }

  const bodyNode = $('body').get(0);
  return isElementNode(bodyNode) ? bodyNode : null;
}

function parseSrcsetBest(srcset: string, baseUrl: string): string | null {
  const candidates: Array<{ score: number; url: string }> = [];
  for (const entry of srcset.split(',')) {
    const parts = entry.trim().split(/\s+/);
    if (!parts[0]) {
      continue;
    }
    const url = normalizeAbsoluteUrl(parts[0], baseUrl);
    if (!url) {
      continue;
    }
    let score = 1;
    const descriptor = parts[1]?.trim().toLowerCase() ?? '';
    if (descriptor.endsWith('w') && /^\d+$/.test(descriptor.slice(0, -1))) {
      const widthVal = Number(descriptor.slice(0, -1));
      if (widthVal < LIMITS.minImageDimensionPx) {
        continue;
      }
      score = widthVal;
    } else if (descriptor.endsWith('x')) {
      const scale = Number(descriptor.slice(0, -1));
      if (Number.isFinite(scale) && scale > 0) {
        score = scale * 1_000;
      }
    }
    candidates.push({ score, url });
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]!.url;
}

function extractImgUrlFromElement(
  $: cheerio.CheerioAPI,
  imgEl: Element,
  baseUrl: string
): string | null {
  const $img = $(imgEl);
  for (const attr of ['data-srcset', 'srcset']) {
    const val = $img.attr(attr);
    if (val?.trim()) {
      const best = parseSrcsetBest(val, baseUrl);
      if (best) {
        return best;
      }
    }
  }

  const parent = imgEl.parent;
  if (isElementNode(parent) && parent.tagName.toLowerCase() === 'picture') {
    let foundFromPicture: string | null = null;
    $(parent)
      .find('source')
      .each((_, sourceNode) => {
        if (foundFromPicture || !isElementNode(sourceNode)) {
          return;
        }
        const $source = $(sourceNode);
        for (const attr of ['data-srcset', 'srcset']) {
          const val = $source.attr(attr);
          if (val?.trim()) {
            const best = parseSrcsetBest(val, baseUrl);
            if (best) {
              foundFromPicture = best;
              return;
            }
          }
        }
      });
    if (foundFromPicture) {
      return foundFromPicture;
    }
  }

  for (const attr of [
    'data-hi-res-src',
    'data-full-src',
    'data-original',
    'data-lazy-src',
    'data-src',
    'data-lazy',
    'data-url',
    'src',
  ]) {
    const val = $img.attr(attr);
    const abs = normalizeAbsoluteUrl(val, baseUrl);
    if (abs) {
      return abs;
    }
  }

  return null;
}

function collectImagesFromContainer(
  $: cheerio.CheerioAPI,
  container: Element,
  baseUrl: string
): ImageCandidate[] {
  const out: ImageCandidate[] = [];
  $(container)
    .find('img')
    .each((_, node) => {
      if (!isElementNode(node)) {
        return;
      }
      if (hasNoiseAncestor(node, container)) {
        return;
      }
      const imgUrl = extractImgUrlFromElement($, node, baseUrl);
      if (!imgUrl) {
        return;
      }
      const width = parsePositiveInt(node.attribs?.width);
      const height = parsePositiveInt(node.attribs?.height);
      const alt = stripOrUndefined(node.attribs?.alt);
      const classes = node.attribs?.class ?? '';

      if (isValidImageCandidate(imgUrl, { width, height, alt, classes })) {
        out.push({
          url: imgUrl,
          source: 'dom',
          ...(alt ? { alt } : {}),
          score: 60,
        });
      }
    });
  return out;
}

function isDescriptiveVideoLinkText(text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 4) {
    return false;
  }
  return !GENERIC_VIDEO_LINK_TEXT_RE.test(cleaned);
}

function dedupeAndPrioritizeVideos(
  candidates: readonly VideoCandidate[]
): VideoCandidate[] {
  const byKey = new Map<string, VideoCandidate>();
  for (const cand of candidates) {
    const key = `${cand.platform}|${cand.embedUrl}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...cand });
    } else {
      if (cand.title && !existing.title) {
        existing.title = cand.title;
      }
      if (existing.url.includes('/watch?v=') && cand.url.includes('/shorts/')) {
        existing.url = cand.url;
      }
      if (
        HIGH_TRUST_VIDEO_SOURCES.has(cand.source) &&
        !HIGH_TRUST_VIDEO_SOURCES.has(existing.source)
      ) {
        existing.source = cand.source;
      }
    }
  }

  const deduped = Array.from(byKey.values());
  const highTrust = deduped.filter((v) => HIGH_TRUST_VIDEO_SOURCES.has(v.source));
  return highTrust.length > 0 ? highTrust : deduped;
}

function dedupeAndRankImages(
  candidates: readonly ImageCandidate[]
): ImageCandidate[] {
  const byUrl = new Map<string, ImageCandidate>();
  for (const cand of candidates) {
    const existing = byUrl.get(cand.url);
    const candScore = cand.score ?? 50;
    if (!existing) {
      byUrl.set(cand.url, { ...cand, score: candScore });
    } else {
      const existingScore = existing.score ?? 50;
      if (candScore > existingScore) {
        existing.score = candScore;
        existing.source = cand.source;
      }
      if (cand.alt && !existing.alt) {
        existing.alt = cand.alt;
      }
    }
  }

  return Array.from(byUrl.values()).sort(
    (a, b) => (b.score ?? 0) - (a.score ?? 0)
  );
}

/**
 * Extracts trusted video embeds (JSON-LD, iframe, video/source, Instagram/TikTok blockquotes,
 * and descriptive article links as fallback).
 */
export function extractVideoCandidates(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  jsonLdRecipes: readonly Record<string, unknown>[] = [],
  jsonLdVideos: readonly Record<string, unknown>[] = []
): VideoCandidate[] {
  const videos: VideoCandidate[] = [];

  for (const recipeObj of jsonLdRecipes) {
    if ('video' in recipeObj) {
      extractVideosFromJsonLdObj(recipeObj.video, baseUrl, 'jsonld_recipe', videos);
    }
  }

  for (const vidObj of jsonLdVideos) {
    extractVideosFromJsonLdObj(vidObj, baseUrl, 'jsonld_graph', videos);
  }

  $('iframe').each((_, node) => {
    if (!isElementNode(node)) return;
    const title = stripOrUndefined(node.attribs?.title);
    for (const attr of ['src', 'data-src', 'data-lazy-src']) {
      const raw = node.attribs?.[attr];
      if (raw) {
        const cand = normalizeVideoUrl(raw, baseUrl, { title, source: 'iframe' });
        if (cand) videos.push(cand);
      }
    }
  });

  $('video').each((_, node) => {
    if (!isElementNode(node)) return;
    for (const attr of ['src', 'data-src']) {
      const raw = node.attribs?.[attr];
      if (raw) {
        const cand = normalizeVideoUrl(raw, baseUrl, { source: 'video-tag' });
        if (cand) videos.push(cand);
      }
    }
    $(node)
      .find('source')
      .each((__, sourceNode) => {
        if (!isElementNode(sourceNode)) return;
        for (const attr of ['src', 'data-src']) {
          const raw = sourceNode.attribs?.[attr];
          if (raw) {
            const cand = normalizeVideoUrl(raw, baseUrl, { source: 'video-source' });
            if (cand) videos.push(cand);
          }
        }
      });
  });

  $('blockquote.instagram-media[data-instgrm-permalink]').each((_, node) => {
    if (!isElementNode(node)) return;
    const raw = node.attribs?.['data-instgrm-permalink'];
    if (raw) {
      const cand = normalizeVideoUrl(raw, baseUrl, {
        source: 'instagram-blockquote',
      });
      if (cand) videos.push(cand);
    }
  });

  $('blockquote.tiktok-embed').each((_, node) => {
    if (!isElementNode(node)) return;
    const cite = node.attribs?.cite;
    if (cite) {
      const cand = normalizeVideoUrl(cite, baseUrl, {
        source: 'tiktok-blockquote',
      });
      if (cand) videos.push(cand);
      return;
    }
    const vid = stripOrUndefined(node.attribs?.['data-video-id']);
    if (vid && /^\d+$/.test(vid)) {
      videos.push({
        url: `https://www.tiktok.com/embed/v2/${vid}`,
        platform: 'tiktok',
        embedUrl: `https://www.tiktok.com/embed/v2/${vid}`,
        source: 'tiktok-blockquote',
      });
    }
  });

  if (!videos.some((v) => HIGH_TRUST_VIDEO_SOURCES.has(v.source))) {
    const articleRoot = findArticleRoot($);
    if (articleRoot) {
      $(articleRoot)
        .find('a[href]')
        .each((_, node) => {
          if (!isElementNode(node) || hasNoiseAncestor(node, articleRoot)) {
            return;
          }
          const href = node.attribs?.href;
          if (!href) return;
          const anchorText = $(node).text().replace(/\s+/g, ' ').trim();
          if (!isDescriptiveVideoLinkText(anchorText)) {
            return;
          }
          const cand = normalizeVideoUrl(href, baseUrl, {
            title: anchorText,
            source: 'article-link',
          });
          if (cand) videos.push(cand);
        });
    }
  }

  return dedupeAndPrioritizeVideos(videos);
}

function extractCleanArticleText($: cheerio.CheerioAPI): string {
  const root = findArticleRoot($);
  const $root: cheerio.Cheerio<AnyNode> = root ? $(root).clone() : $.root().clone();

  $root.find('script, style, noscript, svg, nav, footer, aside, iframe, form').remove();

  $root.find('*').each((_, node) => {
    if (!isElementNode(node)) {
      return;
    }
    const tag = node.tagName.toLowerCase();
    if (tag === 'html' || tag === 'head' || tag === 'body') {
      return;
    }
    if (isNoiseElement(node)) {
      $(node).remove();
    }
  });

  const rawText = $root.text();
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);

  return lines.join('\n');
}

/**
 * Parses an HTML document into JSON-LD recipe data, OpenGraph/DOM images, trusted videos,
 * and noise-stripped article text.
 */
export function parseHtmlDocument(
  html: string,
  sourceUrl: string,
  finalUrl: string = sourceUrl
): ParsedHtmlDocument {
  const $ = cheerio.load(html);

  const baseHref = $('base[href]').first().attr('href');
  const baseUrl = normalizeAbsoluteUrl(baseHref, finalUrl) ?? finalUrl;

  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
  const ogTitle = stripOrUndefined($("meta[property='og:title']").first().attr('content'));
  const ogDescription = stripOrUndefined(
    $("meta[property='og:description']").first().attr('content')
  );
  const metaDescription = stripOrUndefined(
    $("meta[name='description']").first().attr('content')
  );
  const languageHint = stripOrUndefined($('html').first().attr('lang'))?.slice(0, 10);

  const rawBlocks = parseJsonLdScriptBlocks($);
  const jsonLd = extractJsonLdRecipe(rawBlocks);

  const images: ImageCandidate[] = [];

  for (const recipeObj of jsonLd.recipes) {
    if ('image' in recipeObj) {
      extractImagesFromJsonLdField(recipeObj.image, baseUrl, images);
    }
  }

  const metaImageSelectors = [
    "meta[property='og:image:secure_url']",
    "meta[property='og:image']",
    "meta[name='twitter:image']",
    "meta[itemprop='image']",
  ];
  for (const selector of metaImageSelectors) {
    $(selector).each((_, node) => {
      if (!isElementNode(node)) return;
      const content = node.attribs?.content;
      const abs = normalizeAbsoluteUrl(content, baseUrl);
      if (abs && isValidImageCandidate(abs)) {
        images.push({ url: abs, source: 'og', score: 80 });
      }
    });
  }

  const articleRoot = findArticleRoot($);
  if (articleRoot) {
    let articleImgs = collectImagesFromContainer($, articleRoot, baseUrl);
    const bodyNode = $('body').get(0);
    if (
      articleImgs.length === 0 &&
      isElementNode(bodyNode) &&
      articleRoot !== bodyNode
    ) {
      articleImgs = collectImagesFromContainer($, bodyNode, baseUrl);
    }
    images.push(...articleImgs);
  }

  const videos = extractVideoCandidates($, baseUrl, jsonLd.recipes, jsonLd.videos);

  let articleText = extractCleanArticleText($);
  if (articleText.length < 250) {
    const metaParts: string[] = [];
    for (const part of [ogTitle, ogDescription, metaDescription]) {
      if (part && !metaParts.includes(part)) {
        metaParts.push(part);
      }
    }
    if (metaParts.length > 0) {
      const metaText = metaParts.join('\n\n');
      articleText = articleText ? `${metaText}\n\n${articleText}` : metaText;
    }
  }

  const title = ogTitle || pageTitle || stripOrUndefined(jsonLd.recipe?.name);
  const description = ogDescription || metaDescription;

  return {
    sourceUrl,
    finalUrl,
    sourceDomain: extractSourceDomain(sourceUrl),
    strategy: jsonLd.recipe ? 'direct_jsonld' : 'direct_html',
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    jsonLdRecipe: jsonLd.recipe,
    articleText,
    imageCandidates: dedupeAndRankImages(images),
    videoCandidates: videos,
    pageTitle,
    ...(languageHint ? { languageHint } : {}),
  };
}

function extractMediaFromMarkdown(
  markdown: string,
  baseUrl: string,
  sourceUrl: string
): { images: ImageCandidate[]; videos: VideoCandidate[] } {
  const images: ImageCandidate[] = [];
  const videos: VideoCandidate[] = [];
  const pageUrls = new Set([
    baseUrl.replace(/\/+$/, ''),
    sourceUrl.replace(/\/+$/, ''),
  ]);

  for (const match of markdown.matchAll(MARKDOWN_IMAGE_RE)) {
    const alt = stripOrUndefined(match[1]);
    const abs = normalizeAbsoluteUrl(match[2], baseUrl);
    if (!abs || pageUrls.has(abs.replace(/\/+$/, ''))) {
      continue;
    }
    if (isValidImageCandidate(abs, { alt })) {
      images.push({
        url: abs,
        source: 'jina',
        ...(alt ? { alt } : {}),
        score: 40,
      });
    }
  }

  const handledUrls = new Set<string>();
  for (const match of markdown.matchAll(MARKDOWN_IMAGE_LINK_RE)) {
    handledUrls.add(match[1]!.replace(/[.,;:!?]+$/, ''));
  }

  let scanText = markdown.replace(MARKDOWN_IMAGE_LINK_RE, ' ');
  scanText = scanText.replace(MARKDOWN_IMAGE_RE, ' ');

  for (const match of scanText.matchAll(MARKDOWN_TEXT_LINK_RE)) {
    const linkText = match[1]!.replace(/\s+/g, ' ').trim();
    const cleanedUrl = match[2]!.replace(/[.,;:!?]+$/, '');
    handledUrls.add(cleanedUrl);
    if (!isDescriptiveVideoLinkText(linkText)) {
      continue;
    }
    const cand = normalizeVideoUrl(cleanedUrl, baseUrl, {
      title: linkText,
      source: 'jina-markdown',
    });
    if (cand) {
      videos.push(cand);
    }
  }

  const bareCandidates: VideoCandidate[] = [];
  for (const match of scanText.matchAll(RAW_URL_RE)) {
    const cleanedUrl = match[0]!.replace(/[.,;:!?]+$/, '');
    if (handledUrls.has(cleanedUrl)) {
      continue;
    }
    handledUrls.add(cleanedUrl);
    const cand = normalizeVideoUrl(cleanedUrl, baseUrl, {
      source: 'jina-markdown',
    });
    if (cand) {
      bareCandidates.push(cand);
    }
  }

  const bareSocialCount = bareCandidates.filter(
    (c) => c.platform === 'instagram' || c.platform === 'tiktok'
  ).length;
  for (const cand of bareCandidates) {
    if (
      bareSocialCount >= 2 &&
      (cand.platform === 'instagram' || cand.platform === 'tiktok')
    ) {
      continue;
    }
    videos.push(cand);
  }

  return {
    images: dedupeAndRankImages(images),
    videos: dedupeAndPrioritizeVideos(videos),
  };
}

/**
 * Fetches markdown content via r.jina.ai (10s timeout, 2 MB cap, optional JINA_API_KEY).
 */
export async function fetchViaJina(
  url: string,
  options: ScrapeOptions = {}
): Promise<JinaFetchResult | null> {
  const env = options.env ?? process.env;
  const jinaApiKey = env.JINA_API_KEY?.trim();
  const headers: Record<string, string> = {
    'User-Agent': JINA_USER_AGENT,
    Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.8',
  };
  if (jinaApiKey) {
    headers.Authorization = `Bearer ${jinaApiKey}`;
  }

  const jinaUrl = `https://r.jina.ai/${url}`;

  let response: Response;
  try {
    const res = await safeFetch(jinaUrl, {
      method: 'GET',
      headers,
      timeoutMs: options.jinaTimeoutMs ?? TIMEOUTS.jinaFetchMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
    response = res.response;
  } catch (err) {
    if (err instanceof PipelineError && err.code === 'BLOCKED_URL') {
      throw err;
    }
    return null;
  }

  if (!response.ok) {
    if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return null;
  }

  let markdown: string;
  try {
    markdown = (await readResponseTextWithLimit(response, LIMITS.maxHtmlBytes)).trim();
  } catch {
    return null;
  }

  if (!markdown) {
    return null;
  }

  const media = extractMediaFromMarkdown(markdown, url, url);
  return {
    markdown,
    imageCandidates: media.images,
    videoCandidates: media.videos,
  };
}

/**
 * Fast HTML/JSON-LD scraper with conditional r.jina.ai fallback and strict SCRAPE_BLOCKED detection.
 * - Skips r.jina.ai when valid Schema.org Recipe JSON-LD is found (`direct_jsonld`)
 *   OR non-challenge article text >= 400 chars with >= 1 valid image (`direct_html`).
 * - Propagates `BLOCKED_URL` (400) unchanged on SSRF violations / unsafe redirects.
 * - Throws `PipelineError(422, 'SCRAPE_BLOCKED')` when blocked or < 120 usable chars so zero AI calls run.
 */
export async function scrapeRecipePage(
  sourceUrl: string,
  options: ScrapeOptions = {}
): Promise<ScrapedPageData> {
  const headers = isFacebookHost(sourceUrl)
    ? FACEBOOK_CRAWLER_HEADERS
    : BROWSER_HEADERS;

  let directParsed: ParsedHtmlDocument | null = null;
  let directWasBlockedOrFailed = false;

  try {
    const { response, finalUrl } = await safeFetch(sourceUrl, {
      method: 'GET',
      headers,
      timeoutMs: options.directTimeoutMs ?? TIMEOUTS.directFetchMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });

    if (response.ok) {
      try {
        const html = await readResponseTextWithLimit(response, LIMITS.maxHtmlBytes);
        directParsed = parseHtmlDocument(html, sourceUrl, finalUrl);
      } catch {
        directWasBlockedOrFailed = true;
      }
    } else {
      if (response.body) {
        response.body.cancel().catch(() => {});
      }
      directWasBlockedOrFailed = true;
    }
  } catch (err) {
    if (err instanceof PipelineError && err.code === 'BLOCKED_URL') {
      throw err;
    }
    directWasBlockedOrFailed = true;
  }

  // Fast path 1: Valid Schema.org Recipe JSON-LD -> skip r.jina.ai completely
  if (directParsed && isUsableJsonLdRecipe(directParsed.jsonLdRecipe ?? null)) {
    logInfo('scrape_completed', {
      sourceDomain: directParsed.sourceDomain,
      scrapeStrategy: 'direct_jsonld',
      imageCount: directParsed.imageCandidates.length,
    });
    return {
      sourceUrl: directParsed.sourceUrl,
      finalUrl: directParsed.finalUrl,
      sourceDomain: directParsed.sourceDomain,
      strategy: 'direct_jsonld',
      ...(directParsed.title ? { title: directParsed.title } : {}),
      ...(directParsed.description ? { description: directParsed.description } : {}),
      jsonLdRecipe: directParsed.jsonLdRecipe,
      articleText: directParsed.articleText,
      imageCandidates: directParsed.imageCandidates,
      videoCandidates: directParsed.videoCandidates,
    };
  }

  const directIsChallenge =
    !directParsed ||
    isChallengeOrErrorText(directParsed.articleText, directParsed.pageTitle);

  // Fast path 2: Rich non-challenge HTML (>= 400 chars + >= 1 valid image) -> skip r.jina.ai completely
  if (
    directParsed &&
    !directIsChallenge &&
    directParsed.articleText.length >= LIMITS.minRichHtmlChars &&
    directParsed.imageCandidates.length >= 1
  ) {
    logInfo('scrape_completed', {
      sourceDomain: directParsed.sourceDomain,
      scrapeStrategy: 'direct_html',
      imageCount: directParsed.imageCandidates.length,
    });
    return {
      sourceUrl: directParsed.sourceUrl,
      finalUrl: directParsed.finalUrl,
      sourceDomain: directParsed.sourceDomain,
      strategy: 'direct_html',
      ...(directParsed.title ? { title: directParsed.title } : {}),
      ...(directParsed.description ? { description: directParsed.description } : {}),
      jsonLdRecipe: directParsed.jsonLdRecipe ?? null,
      articleText: directParsed.articleText,
      imageCandidates: directParsed.imageCandidates,
      videoCandidates: directParsed.videoCandidates,
    };
  }

  // Conditional fallback: call r.jina.ai only when direct fetch failed, was blocked, or yielded thin/imageless HTML
  const jinaResult = await fetchViaJina(sourceUrl, options);
  const jinaIsUsable =
    jinaResult !== null &&
    !isChallengeOrErrorText(jinaResult.markdown) &&
    jinaResult.markdown.trim().length >= LIMITS.minUsableScrapeChars;

  if (jinaIsUsable && jinaResult) {
    const baseImages = !directIsChallenge && directParsed ? directParsed.imageCandidates : [];
    const baseVideos = !directIsChallenge && directParsed ? directParsed.videoCandidates : [];
    const mergedImages = dedupeAndRankImages([
      ...baseImages,
      ...jinaResult.imageCandidates,
    ]);
    const mergedVideos = dedupeAndPrioritizeVideos([
      ...baseVideos,
      ...(baseVideos.length === 0 ? jinaResult.videoCandidates : []),
    ]);

    const finalUrl = directParsed?.finalUrl ?? sourceUrl;
    const sourceDomain = extractSourceDomain(sourceUrl);

    logInfo('scrape_completed', {
      sourceDomain,
      scrapeStrategy: 'jina',
      imageCount: mergedImages.length,
    });

    return {
      sourceUrl,
      finalUrl,
      sourceDomain,
      strategy: 'jina',
      ...(directParsed?.title && !directIsChallenge
        ? { title: directParsed.title }
        : {}),
      ...(directParsed?.description && !directIsChallenge
        ? { description: directParsed.description }
        : {}),
      jsonLdRecipe: directParsed?.jsonLdRecipe ?? null,
      articleText: jinaResult.markdown,
      imageCandidates: mergedImages,
      videoCandidates: mergedVideos,
    };
  }

  // If Jina failed/blocked, but direct non-challenge HTML had >= 120 usable chars (e.g. text-only post)
  if (
    directParsed &&
    !directWasBlockedOrFailed &&
    !directIsChallenge &&
    directParsed.articleText.trim().length >= LIMITS.minUsableScrapeChars
  ) {
    logInfo('scrape_completed', {
      sourceDomain: directParsed.sourceDomain,
      scrapeStrategy: 'direct_html',
      imageCount: directParsed.imageCandidates.length,
    });
    return {
      sourceUrl: directParsed.sourceUrl,
      finalUrl: directParsed.finalUrl,
      sourceDomain: directParsed.sourceDomain,
      strategy: 'direct_html',
      ...(directParsed.title ? { title: directParsed.title } : {}),
      ...(directParsed.description ? { description: directParsed.description } : {}),
      jsonLdRecipe: directParsed.jsonLdRecipe ?? null,
      articleText: directParsed.articleText,
      imageCandidates: directParsed.imageCandidates,
      videoCandidates: directParsed.videoCandidates,
    };
  }

  throw new PipelineError({
    status: 422,
    code: 'SCRAPE_BLOCKED',
    message:
      'Ta strona blokuje automatyczne pobieranie treści lub nie zawiera wystarczającej ilości tekstu przepisu. Skopiuj tekst przepisu i użyj zakładki „Wklej tekst przepisu”.',
    sourceUrl,
  });
}
