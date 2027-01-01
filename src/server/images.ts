import {
  BROWSER_HEADERS,
  EPHEMERAL_IMAGE_HOST_RE,
  EPHEMERAL_QUERY_PARAMS,
  GITHUB_REPO,
  IMAGE_NOISE_PATH_RE,
  IMAGE_NOISE_TOKEN_RE,
  LIMITS,
  SOCIAL_UI_IMAGE_URL_RE,
  TIMEOUTS,
  WIKIMEDIA_USER_AGENT,
} from './constants.js';
import { logInfo } from './logger.js';
import {
  isSafeImageFilename,
  readResponseBufferWithLimit,
  safeFetch,
  sanitizeSlug,
} from './security.js';
import {
  PipelineError,
  type DnsLookupFn,
  type FetchFn,
  type ImageCandidate,
  type PersistedImageAsset,
  type VerifiedImageResult,
} from './types.js';

export type SupportedImageFormat = 'png' | 'gif' | 'webp' | 'jpeg';

export interface ParsedImageDimensions {
  width: number;
  height: number;
  format: SupportedImageFormat;
}

export interface DetectedImageMagic {
  format: SupportedImageFormat;
  ext: '.png' | '.gif' | '.webp' | '.jpg';
  contentType: 'image/png' | 'image/gif' | 'image/webp' | 'image/jpeg';
}

export interface ImageCandidateValidationOptions {
  width?: number | null;
  height?: number | null;
  alt?: string;
  classes?: string;
  strictDimensions?: boolean;
}

export interface ImageVerifyOptions {
  maxCandidates?: number;
  timeoutMs?: number;
  referer?: string;
  userAgent?: string;
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
}

export interface EphemeralImageItem {
  url: string;
  suffix?: string;
}

export interface ImageDownloadOptions {
  timeoutMs?: number;
  referer?: string;
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
}

export interface DownloadEphemeralResult {
  assets: PersistedImageAsset[];
  urlMap: Map<string, string>;
}

export interface FallbackSearchOptions {
  budgetMs?: number;
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
}

export interface FallbackImageMatch {
  url: string;
  caption: string;
  source: string;
}

export interface RecipeImageInput {
  url: string;
  caption?: string;
  isMain?: boolean;
}

export interface ResolveRecipeImagesInput {
  slug: string;
  title: string;
  selectedImages: RecipeImageInput[];
  scrapedCandidates?: ImageCandidate[];
  steps?: Array<{ stepNumber: number; imageUrl?: string; [key: string]: unknown }>;
  imageSearchQueries?: string[];
  referer?: string;
}

export interface ResolveRecipeImagesOptions {
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
  probeTimeoutMs?: number;
  downloadTimeoutMs?: number;
  fallbackBudgetMs?: number;
}

export interface ResolvedRecipeImages {
  images: Array<{ url: string; caption?: string; isMain: boolean }>;
  stepImageRewrites: Record<string, string>;
  persistedAssets: PersistedImageAsset[];
  fallbackImageUsed: boolean;
}

const URL_DIM_SUFFIX_RE = /-(\d{1,4})x(\d{1,4})(?:\.[a-z0-9]+)?$/i;

const REJECTED_IMAGE_MIMES = new Set([
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const FALLBACK_NOISE_TITLE_RE =
  /(?:^|[\s_\-/])(halloween|jack-o-lantern|pumpkin[\s_-]*patch|map|flag|coat[\s_-]*of[\s_-]*arms|logo|icon|diagram|portrait|building|street|stamp|coin|herbarium|botanical|list[\s_-]+of|lista[\s_-]+|disambiguation|ujednoznacznienie|mcdonald'?s?|burger[\s_-]*king|kfc|wendy'?s?|taco[\s_-]*bell|subway|domino'?s?|pizza[\s_-]*hut|starbucks|dunkin|fast[\s_-]*food|supermarket|grocery|packaging|receipt|storefront|menu[\s_-]*board)(?:$|[\s_\-/.',])/i;

const FALLBACK_QUERY_STOPWORDS = new Set([
  'z',
  'ze',
  'na',
  'w',
  'we',
  'po',
  'do',
  'od',
  'i',
  'oraz',
  'with',
  'and',
  'in',
  'on',
  'of',
  'the',
  'a',
  'an',
]);

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function readAscii(data: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < data.length; i += 1) {
    out += String.fromCharCode(data[i]!);
  }
  return out;
}

function readUint16BE(data: Uint8Array, offset: number): number {
  return ((data[offset]! << 8) | data[offset + 1]!) >>> 0;
}

function readUint16LE(data: Uint8Array, offset: number): number {
  return (data[offset]! | (data[offset + 1]! << 8)) >>> 0;
}

function readUint24LE(data: Uint8Array, offset: number): number {
  return (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16)) >>> 0;
}

function readUint32BE(data: Uint8Array, offset: number): number {
  return (
    ((data[offset]! << 24) |
      (data[offset + 1]! << 16) |
      (data[offset + 2]! << 8) |
      data[offset + 3]!) >>>
    0
  );
}

function readUint32LE(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24)) >>>
    0
  );
}

export function detectImageFormatFromMagicBytes(
  data: Uint8Array
): DetectedImageMagic | null {
  if (data.length < 10) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return { format: 'png', ext: '.png', contentType: 'image/png' };
  }

  // GIF: GIF87a or GIF89a
  const gifSig = readAscii(data, 0, 6);
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { format: 'gif', ext: '.gif', contentType: 'image/gif' };
  }

  // WebP: RIFF....WEBP
  if (
    data.length >= 12 &&
    readAscii(data, 0, 4) === 'RIFF' &&
    readAscii(data, 8, 12) === 'WEBP'
  ) {
    return { format: 'webp', ext: '.webp', contentType: 'image/webp' };
  }

  // JPEG: FF D8 FF
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { format: 'jpeg', ext: '.jpg', contentType: 'image/jpeg' };
  }

  return null;
}

function looksLikeAvifMagic(data: Uint8Array): boolean {
  if (data.length < 12) {
    return false;
  }
  const boxType = readAscii(data, 4, 8);
  if (boxType !== 'ftyp') {
    return false;
  }
  const brand = readAscii(data, 8, Math.min(data.length, 24));
  return brand.includes('avif') || brand.includes('avis');
}

function looksLikeTextOrSvgPayload(data: Uint8Array): boolean {
  const sampleLen = Math.min(data.length, 128);
  const head = readAscii(data, 0, sampleLen).trimStart().toLowerCase();
  return (
    head.startsWith('<svg') ||
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<?xml')
  );
}

/**
 * Pure-JS image dimension parser for PNG, GIF, WebP (VP8X/VP8/VP8L), and JPEG headers.
 * Zero native dependencies (no sharp).
 */
export function parseImageDimensions(data: Uint8Array): ParsedImageDimensions | null {
  if (data.length < 10) {
    return null;
  }

  // PNG: signature + IHDR width/height at offsets 16..24
  if (
    data.length >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a &&
    readAscii(data, 12, 16) === 'IHDR'
  ) {
    const width = readUint32BE(data, 16);
    const height = readUint32BE(data, 20);
    return width > 0 && height > 0 ? { width, height, format: 'png' } : null;
  }

  // GIF: GIF87a / GIF89a little-endian uint16 at offsets 6..10
  const gifSig = readAscii(data, 0, 6);
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    const width = readUint16LE(data, 6);
    const height = readUint16LE(data, 8);
    return width > 0 && height > 0 ? { width, height, format: 'gif' } : null;
  }

  // WebP: RIFF....WEBP
  if (
    data.length >= 30 &&
    readAscii(data, 0, 4) === 'RIFF' &&
    readAscii(data, 8, 12) === 'WEBP'
  ) {
    const chunkType = readAscii(data, 12, 16);
    if (chunkType === 'VP8X') {
      const width = 1 + readUint24LE(data, 24);
      const height = 1 + readUint24LE(data, 27);
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
    if (
      chunkType === 'VP8 ' &&
      data[23] === 0x9d &&
      data[24] === 0x01 &&
      data[25] === 0x2a
    ) {
      const width = readUint16LE(data, 26) & 0x3fff;
      const height = readUint16LE(data, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
    if (chunkType === 'VP8L' && data[20] === 0x2f) {
      const bits = readUint32LE(data, 21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
  }

  // JPEG: scan SOF markers
  if (data[0] === 0xff && data[1] === 0xd8) {
    let idx = 2;
    const len = data.length;
    while (idx + 4 <= len) {
      if (data[idx] !== 0xff) {
        idx += 1;
        continue;
      }
      while (idx < len && data[idx] === 0xff) {
        idx += 1;
      }
      if (idx >= len) {
        break;
      }
      const marker = data[idx]!;
      idx += 1;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue;
      }
      if (idx + 2 > len) {
        break;
      }
      const segLen = readUint16BE(data, idx);
      if (segLen < 2) {
        break;
      }
      if (SOF_MARKERS.has(marker) && idx + 7 <= len) {
        const height = readUint16BE(data, idx + 3);
        const width = readUint16BE(data, idx + 5);
        return width > 0 && height > 0 ? { width, height, format: 'jpeg' } : null;
      }
      idx += segLen;
    }
  }

  return null;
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
  const num = Math.trunc(Number(match[1]));
  return num > 0 ? num : null;
}

export function isValidImageCandidate(
  url: string,
  options: ImageCandidateValidationOptions = {}
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const pathLower = parsed.pathname.toLowerCase();
  if (pathLower.endsWith('.svg') || pathLower.endsWith('.ico')) {
    return false;
  }

  if (SOCIAL_UI_IMAGE_URL_RE.test(url)) {
    return false;
  }

  const strictDimensions = options.strictDimensions !== false;
  if (strictDimensions) {
    if (
      options.width !== undefined &&
      options.width !== null &&
      options.width < LIMITS.minImageDimensionPx
    ) {
      return false;
    }
    if (
      options.height !== undefined &&
      options.height !== null &&
      options.height < LIMITS.minImageDimensionPx
    ) {
      return false;
    }

    const dimMatch = URL_DIM_SUFFIX_RE.exec(pathLower);
    if (dimMatch) {
      const wUrl = Number(dimMatch[1]);
      const hUrl = Number(dimMatch[2]);
      if (wUrl < LIMITS.minImageDimensionPx || hUrl < LIMITS.minImageDimensionPx) {
        return false;
      }
    }

    for (const key of ['w', 'width', 'h', 'height']) {
      for (const val of parsed.searchParams.getAll(key)) {
        const num = parsePositiveInt(val);
        if (num !== null && num < LIMITS.minImageDimensionPx) {
          return false;
        }
      }
    }
  }

  if (IMAGE_NOISE_PATH_RE.test(pathLower)) {
    return false;
  }

  const filename = pathLower.slice(pathLower.lastIndexOf('/') + 1);
  if (filename && IMAGE_NOISE_TOKEN_RE.test(filename)) {
    return false;
  }
  if (options.classes && IMAGE_NOISE_TOKEN_RE.test(options.classes)) {
    return false;
  }
  if (options.alt && IMAGE_NOISE_TOKEN_RE.test(options.alt)) {
    return false;
  }

  return true;
}

export function isEphemeralImageUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (EPHEMERAL_IMAGE_HOST_RE.test(host)) {
    return true;
  }

  for (const key of parsed.searchParams.keys()) {
    if (EPHEMERAL_QUERY_PARAMS.has(key.toLowerCase())) {
      return true;
    }
  }

  return false;
}

function parseContentRangeTotal(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const match = /\/(\d+)$/.exec(headerValue.trim());
  if (!match) {
    return null;
  }
  const total = Number(match[1]);
  return Number.isFinite(total) ? total : null;
}

async function readSampleBytes(
  response: Response,
  maxBytes: number
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) {
    const full = new Uint8Array(await response.arrayBuffer());
    if (full.byteLength > maxBytes) {
      return { bytes: full.slice(0, maxBytes), truncated: true };
    }
    return { bytes: full, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, truncated };
}

async function probeSingleImage(
  url: string,
  options: ImageVerifyOptions
): Promise<VerifiedImageResult> {
  const headers: Record<string, string> = {
    'User-Agent': options.userAgent ?? BROWSER_HEADERS['User-Agent']!,
    Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
    Range: `bytes=0-${LIMITS.imageProbeRangeBytes - 1}`,
  };
  if (options.referer) {
    headers.Referer = options.referer;
  }

  let response: Response;
  try {
    const result = await safeFetch(url, {
      method: 'GET',
      headers,
      timeoutMs: options.timeoutMs ?? TIMEOUTS.imageProbeMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
    response = result.response;
  } catch (err) {
    if (err instanceof PipelineError && err.code === 'BLOCKED_URL') {
      return { url, status: 'rejected', reason: 'blocked_url' };
    }
    return { url, status: 'inconclusive', reason: 'network_error' };
  }

  const status = response.status;
  if (status === 400 || status === 404 || status === 410) {
    if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return { url, status: 'rejected', reason: `http_${status}` };
  }

  if (status >= 400) {
    if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return { url, status: 'inconclusive', reason: `http_${status}` };
  }

  const rawContentType = response.headers.get('content-type') ?? '';
  const contentType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    contentType &&
    (!contentType.startsWith('image/') || REJECTED_IMAGE_MIMES.has(contentType))
  ) {
    if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return { url, status: 'rejected', contentType, reason: 'invalid_content_type' };
  }

  const rangeTotal = parseContentRangeTotal(response.headers.get('content-range'));
  const rawContentLength = response.headers.get('content-length');
  const contentLength =
    rawContentLength && /^\d+$/.test(rawContentLength.trim())
      ? Number(rawContentLength.trim())
      : null;

  const declaredTotalBytes =
    rangeTotal ?? (status === 200 ? contentLength : null);

  if (declaredTotalBytes !== null && declaredTotalBytes < LIMITS.minImageBytes) {
    if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return {
      url,
      status: 'rejected',
      contentType: contentType || undefined,
      bytes: declaredTotalBytes,
      reason: 'too_small_bytes',
    };
  }

  let sample: Uint8Array;
  let truncated: boolean;
  try {
    const read = await readSampleBytes(response, LIMITS.imageProbeRangeBytes);
    sample = read.bytes;
    truncated = read.truncated;
  } catch {
    return { url, status: 'inconclusive', reason: 'read_error' };
  }

  if (looksLikeTextOrSvgPayload(sample)) {
    return {
      url,
      status: 'rejected',
      contentType: contentType || undefined,
      reason: 'non_image_payload',
    };
  }

  const effectiveBytes = declaredTotalBytes ?? sample.byteLength;
  if (
    !truncated &&
    status === 200 &&
    sample.byteLength < LIMITS.minImageBytes
  ) {
    return {
      url,
      status: 'rejected',
      contentType: contentType || undefined,
      bytes: sample.byteLength,
      reason: 'too_small_bytes',
    };
  }

  const dims = parseImageDimensions(sample);
  if (dims) {
    if (
      dims.width < LIMITS.minImageDimensionPx ||
      dims.height < LIMITS.minImageDimensionPx
    ) {
      return {
        url,
        status: 'rejected',
        contentType: contentType || undefined,
        width: dims.width,
        height: dims.height,
        bytes: effectiveBytes,
        reason: 'too_small_dimensions',
      };
    }
  } else if (!contentType && !looksLikeAvifMagic(sample)) {
    return {
      url,
      status: 'rejected',
      bytes: effectiveBytes,
      reason: 'unknown_image_format',
    };
  }

  return {
    url,
    status: 'verified',
    contentType: contentType || undefined,
    width: dims?.width,
    height: dims?.height,
    bytes: effectiveBytes,
  };
}

/**
 * Probes up to 6 image candidates in parallel via Promise.allSettled with SSRF checks.
 * Retains inconclusive results (e.g. hotlink 403) ONLY when zero candidates verify cleanly.
 */
export async function verifyImageCandidatesParallel(
  candidates: ReadonlyArray<ImageCandidate | string>,
  options: ImageVerifyOptions = {}
): Promise<VerifiedImageResult[]> {
  const cap = Math.min(
    Math.max(1, options.maxCandidates ?? LIMITS.maxImageCandidatesToProbe),
    LIMITS.maxImageCandidatesToProbe
  );

  const uniqueUrls: string[] = [];
  const seen = new Set<string>();

  for (const item of candidates) {
    const url = typeof item === 'string' ? item.trim() : item.url.trim();
    const alt = typeof item === 'string' ? undefined : item.alt;
    if (!url || seen.has(url)) {
      continue;
    }
    if (!isValidImageCandidate(url, { alt })) {
      continue;
    }
    seen.add(url);
    uniqueUrls.push(url);
    if (uniqueUrls.length >= cap) {
      break;
    }
  }

  if (uniqueUrls.length === 0) {
    return [];
  }

  const settled = await Promise.allSettled(
    uniqueUrls.map((url) => probeSingleImage(url, options))
  );

  const verified: VerifiedImageResult[] = [];
  const inconclusive: VerifiedImageResult[] = [];

  for (const outcome of settled) {
    if (outcome.status !== 'fulfilled') {
      continue;
    }
    const res = outcome.value;
    if (res.status === 'verified') {
      verified.push(res);
    } else if (res.status === 'inconclusive') {
      inconclusive.push(res);
    }
  }

  if (verified.length > 0) {
    return verified;
  }

  return inconclusive;
}

/**
 * Downloads ephemeral CDN image URLs (<= 5 MB, magic-byte validated, safe filename checked)
 * and returns base64-encoded PersistedImageAsset payloads ready for atomic GitHub commit.
 */
export async function downloadEphemeralImages(
  items: ReadonlyArray<string | EphemeralImageItem>,
  slug: string,
  options: ImageDownloadOptions = {}
): Promise<DownloadEphemeralResult> {
  const safeSlug = sanitizeSlug(slug);
  if (!safeSlug) {
    return { assets: [], urlMap: new Map() };
  }

  const tasks: Array<{ url: string; suffix: string }> = [];
  const seenUrls = new Set<string>();

  items.forEach((entry, idx) => {
    const rawUrl = typeof entry === 'string' ? entry.trim() : entry.url.trim();
    const suffix =
      typeof entry === 'string'
        ? idx === 0
          ? 'main'
          : `step-${idx}`
        : entry.suffix ?? (idx === 0 ? 'main' : `step-${idx}`);
    if (!rawUrl || seenUrls.has(rawUrl) || !isEphemeralImageUrl(rawUrl)) {
      return;
    }
    seenUrls.add(rawUrl);
    tasks.push({ url: rawUrl, suffix });
  });

  if (tasks.length === 0) {
    return { assets: [], urlMap: new Map() };
  }

  const downloadOne = async (task: {
    url: string;
    suffix: string;
  }): Promise<PersistedImageAsset | null> => {
    const headers: Record<string, string> = {
      'User-Agent': BROWSER_HEADERS['User-Agent']!,
      Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
    };
    if (options.referer) {
      headers.Referer = options.referer;
    }

    let response: Response;
    try {
      const res = await safeFetch(task.url, {
        method: 'GET',
        headers,
        timeoutMs: options.timeoutMs ?? TIMEOUTS.imageDownloadMs,
        fetchImpl: options.fetchImpl,
        dnsLookup: options.dnsLookup,
      });
      response = res.response;
    } catch {
      return null;
    }

    if (!response.ok) {
      if (response.body) {
        response.body.cancel().catch(() => {});
      }
      return null;
    }

    const rawMime = response.headers.get('content-type') ?? '';
    const mime = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mime && (!mime.startsWith('image/') || REJECTED_IMAGE_MIMES.has(mime))) {
      if (response.body) {
        response.body.cancel().catch(() => {});
      }
      return null;
    }

    let buffer: Uint8Array;
    try {
      buffer = await readResponseBufferWithLimit(response, LIMITS.maxImageBytes);
    } catch {
      return null;
    }

    if (buffer.byteLength < LIMITS.minImageBytes) {
      return null;
    }

    if (looksLikeTextOrSvgPayload(buffer)) {
      return null;
    }

    const magic = detectImageFormatFromMagicBytes(buffer);
    if (!magic) {
      return null;
    }

    const dims = parseImageDimensions(buffer);
    if (
      dims &&
      (dims.width < LIMITS.minImageDimensionPx ||
        dims.height < LIMITS.minImageDimensionPx)
    ) {
      return null;
    }

    const filename = `${safeSlug}-${task.suffix}${magic.ext}`;
    if (!isSafeImageFilename(filename)) {
      return null;
    }

    return {
      repoPath: `${GITHUB_REPO.imagesDirPath}/${filename}`,
      publicUrl: `/images/recipes/${filename}`,
      originalUrl: task.url,
      contentType: magic.contentType,
      base64Content: Buffer.from(buffer).toString('base64'),
      sizeBytes: buffer.byteLength,
    };
  };

  const settled = await Promise.allSettled(tasks.map((t) => downloadOne(t)));
  const assets: PersistedImageAsset[] = [];
  const urlMap = new Map<string, string>();

  for (const outcome of settled) {
    if (outcome.status === 'fulfilled' && outcome.value) {
      assets.push(outcome.value);
      urlMap.set(outcome.value.originalUrl, outcome.value.publicUrl);
    }
  }

  return { assets, urlMap };
}

function tokenizeSearchText(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const out = new Set<string>();
  for (const token of matches) {
    if (!FALLBACK_QUERY_STOPWORDS.has(token)) {
      out.add(token);
    }
  }
  return out;
}

function buildImageSearchQueries(title: string, rawQueries?: string[]): string[] {
  const candidates: string[] = [];
  if (Array.isArray(rawQueries)) {
    for (const q of rawQueries) {
      if (typeof q === 'string' && q.trim()) {
        candidates.push(q.trim());
      }
    }
  }

  const cleanTitle = title.trim();
  if (cleanTitle) {
    candidates.push(cleanTitle);
    const simplified = cleanTitle
      .split(/\s+(?:z|ze|na|w|po|with|and|,)\s+/i)[0]
      ?.trim();
    if (
      simplified &&
      simplified.toLowerCase() !== cleanTitle.toLowerCase() &&
      simplified.length >= 4
    ) {
      candidates.push(simplified);
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const q of candidates) {
    const key = q.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(q);
    }
  }

  return deduped.slice(0, 3);
}

function isAcceptableFallbackDims(width: unknown, height: unknown): boolean {
  if (typeof width !== 'number' || typeof height !== 'number') {
    return false;
  }
  if (width < 400 || height < 300) {
    return false;
  }
  const ratio = width / height;
  return ratio >= 0.5 && ratio <= 2.5;
}

function scoreFallbackCandidate(
  candTitle: string,
  query: string,
  titleTokens: Set<string>,
  queryIdx: number,
  isWikipediaArticle: boolean
): number {
  const candTokens = tokenizeSearchText(candTitle);
  const queryTokens = tokenizeSearchText(query);
  if (candTokens.size === 0) {
    return -1;
  }

  let overlapQuery = 0;
  for (const tok of candTokens) {
    if (queryTokens.has(tok)) {
      overlapQuery += 1;
    }
  }

  let overlapTitle = 0;
  for (const tok of candTokens) {
    if (titleTokens.has(tok)) {
      overlapTitle += 1;
    }
  }

  if (overlapQuery === 0 && overlapTitle === 0) {
    return -1;
  }

  if (
    !isWikipediaArticle &&
    queryTokens.size >= 2 &&
    overlapQuery < 2 &&
    overlapTitle < 2
  ) {
    return -1;
  }

  let score = overlapQuery * 3 + overlapTitle * 2;
  if (queryTokens.size > 0) {
    score += (overlapQuery / queryTokens.size) * 2;
  }

  let extraTokens = 0;
  for (const tok of candTokens) {
    if (!queryTokens.has(tok) && !titleTokens.has(tok)) {
      extraTokens += 1;
    }
  }
  score -= Math.min(extraTokens, 6) * 0.4;
  score -= queryIdx * 0.5;
  if (isWikipediaArticle) {
    score += 4;
  }
  if (candTitle.toLowerCase().includes(query.toLowerCase())) {
    score += 3;
  }
  return score;
}

interface RawFallbackItem {
  url: string;
  title: string;
  source: string;
  isWikipedia: boolean;
  query: string;
  queryIdx: number;
}

async function queryWikipediaPageImages(
  query: string,
  lang: 'pl' | 'en',
  queryIdx: number,
  timeoutMs: number,
  options: FallbackSearchOptions
): Promise<RawFallbackItem[]> {
  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  url.searchParams.set('action', 'query');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', query);
  url.searchParams.set('gsrlimit', '5');
  url.searchParams.set('prop', 'pageimages');
  url.searchParams.set('pithumbsize', '1200');
  url.searchParams.set('format', 'json');

  try {
    const { response } = await safeFetch(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      timeoutMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            title?: string;
            thumbnail?: { source?: string; width?: number; height?: number };
          }
        >;
      };
    };
    const pages = payload.query?.pages ?? {};
    const out: RawFallbackItem[] = [];
    for (const page of Object.values(pages)) {
      const pageTitle = (page.title ?? '').trim();
      const thumbUrl = (page.thumbnail?.source ?? '').trim();
      if (!pageTitle || !thumbUrl || FALLBACK_NOISE_TITLE_RE.test(pageTitle)) {
        continue;
      }
      if (!isAcceptableFallbackDims(page.thumbnail?.width, page.thumbnail?.height)) {
        continue;
      }
      if (!isValidImageCandidate(thumbUrl, { alt: pageTitle })) {
        continue;
      }
      out.push({
        url: thumbUrl,
        title: pageTitle,
        source: `wikipedia-${lang}`,
        isWikipedia: true,
        query,
        queryIdx,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function queryWikimediaCommons(
  query: string,
  queryIdx: number,
  timeoutMs: number,
  options: FallbackSearchOptions
): Promise<RawFallbackItem[]> {
  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', `${query} filetype:bitmap`);
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrlimit', '5');
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|size|mime');
  url.searchParams.set('iiurlwidth', '1200');
  url.searchParams.set('format', 'json');

  try {
    const { response } = await safeFetch(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      timeoutMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            title?: string;
            imageinfo?: Array<{
              mime?: string;
              width?: number;
              height?: number;
              thumburl?: string;
              url?: string;
            }>;
          }
        >;
      };
    };
    const pages = payload.query?.pages ?? {};
    const out: RawFallbackItem[] = [];
    for (const page of Object.values(pages)) {
      const rawTitle = (page.title ?? '').replace(/^File:/i, '').trim();
      if (!rawTitle || FALLBACK_NOISE_TITLE_RE.test(rawTitle)) {
        continue;
      }
      const info = page.imageinfo?.[0];
      if (!info) {
        continue;
      }
      const mime = (info.mime ?? '').toLowerCase();
      if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') {
        continue;
      }
      if (!isAcceptableFallbackDims(info.width, info.height)) {
        continue;
      }
      const candidateUrl = (info.thumburl ?? info.url ?? '').trim();
      if (!candidateUrl || !isValidImageCandidate(candidateUrl, { alt: rawTitle })) {
        continue;
      }
      out.push({
        url: candidateUrl,
        title: rawTitle,
        source: 'wikimedia-commons',
        isWikipedia: false,
        query,
        queryIdx,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function queryOpenverse(
  query: string,
  queryIdx: number,
  timeoutMs: number,
  options: FallbackSearchOptions
): Promise<RawFallbackItem[]> {
  const url = new URL('https://api.openverse.org/v1/images/');
  url.searchParams.set('q', query);
  url.searchParams.set('page_size', '5');
  url.searchParams.set('mature', 'false');

  try {
    const { response } = await safeFetch(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      timeoutMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        width?: number;
        height?: number;
      }>;
    };
    const out: RawFallbackItem[] = [];
    for (const item of payload.results ?? []) {
      const itemTitle = (item.title ?? '').trim();
      const itemUrl = (item.url ?? '').trim();
      if (!itemUrl || (itemTitle && FALLBACK_NOISE_TITLE_RE.test(itemTitle))) {
        continue;
      }
      if (!isAcceptableFallbackDims(item.width, item.height)) {
        continue;
      }
      if (!isValidImageCandidate(itemUrl, { alt: itemTitle })) {
        continue;
      }
      out.push({
        url: itemUrl,
        title: itemTitle || query,
        source: 'openverse',
        isWikipedia: false,
        query,
        queryIdx,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Queries Wikipedia (pl/en), Wikimedia Commons, and Openverse in parallel within a 5s total budget,
 * ranks results, and verifies the top candidates before returning a dish photo.
 */
export async function searchFallbackImagesParallel(
  title: string,
  queries?: string[],
  options: FallbackSearchOptions = {}
): Promise<FallbackImageMatch | null> {
  const orderedQueries = buildImageSearchQueries(title, queries);
  if (orderedQueries.length === 0) {
    return null;
  }

  const totalBudgetMs = options.budgetMs ?? TIMEOUTS.imageFallbackSearchMs;
  const deadlineMs = Date.now() + totalBudgetMs;
  const searchTimeoutMs = Math.max(1_000, Math.floor(totalBudgetMs * 0.6));

  const searchPromises: Array<Promise<RawFallbackItem[]>> = [];
  orderedQueries.forEach((query, qIdx) => {
    searchPromises.push(
      queryWikipediaPageImages(query, 'pl', qIdx, searchTimeoutMs, options)
    );
    searchPromises.push(
      queryWikipediaPageImages(query, 'en', qIdx, searchTimeoutMs, options)
    );
    searchPromises.push(
      queryWikimediaCommons(query, qIdx, searchTimeoutMs, options)
    );
    if (qIdx === 0) {
      searchPromises.push(queryOpenverse(query, qIdx, searchTimeoutMs, options));
    }
  });

  const settled = await Promise.allSettled(searchPromises);
  const titleTokens = tokenizeSearchText(title);
  const scored: Array<{ score: number; item: RawFallbackItem }> = [];
  const seenUrls = new Set<string>();

  for (const outcome of settled) {
    if (outcome.status !== 'fulfilled') {
      continue;
    }
    for (const item of outcome.value) {
      if (seenUrls.has(item.url)) {
        continue;
      }
      const score = scoreFallbackCandidate(
        item.title,
        item.query,
        titleTokens,
        item.queryIdx,
        item.isWikipedia
      );
      if (score > 0) {
        seenUrls.add(item.url);
        scored.push({ score, item });
      }
    }
  }

  if (scored.length === 0) {
    return null;
  }

  scored.sort((a, b) => b.score - a.score);
  const topCandidates = scored.slice(0, 4);
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs < 300) {
    return null;
  }

  const verified = await verifyImageCandidatesParallel(
    topCandidates.map((entry) => ({
      url: entry.item.url,
      alt: entry.item.title,
      source: 'fallback' as const,
    })),
    {
      maxCandidates: 4,
      timeoutMs: Math.max(500, remainingMs),
      userAgent: WIKIMEDIA_USER_AGENT,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    }
  );

  const verifiedSet = new Set(
    verified.filter((v) => v.status === 'verified').map((v) => v.url)
  );
  const winner = topCandidates.find((entry) => verifiedSet.has(entry.item.url));
  if (!winner) {
    return null;
  }

  return {
    url: winner.item.url,
    caption: `${title} (zdjęcie poglądowe)`,
    source: winner.item.source,
  };
}

function normalizeMainImageOrder(
  images: Array<{ url: string; caption?: string; isMain?: boolean }>
): Array<{ url: string; caption?: string; isMain: boolean }> {
  if (images.length === 0) {
    return [];
  }
  const mainIdx = Math.max(
    0,
    images.findIndex((img) => img.isMain === true)
  );
  const mainItem = images[mainIdx]!;
  const ordered = [
    mainItem,
    ...images.filter((_, idx) => idx !== mainIdx),
  ];
  return ordered.map((img, idx) => ({
    url: img.url,
    ...(img.caption ? { caption: img.caption } : {}),
    isMain: idx === 0,
  }));
}

/**
 * End-to-end image resolution pipeline:
 * 1. Parallel verification of top candidates (max 6, 4s timeout each).
 * 2. Ephemeral CDN binary download & magic-byte validation (<= 5 MB).
 * 3. Parallel Wikipedia/Wikimedia/Openverse fallback search when zero valid source images remain.
 * 4. Guaranteed `/favicon.svg` floor so `images.length >= 1` always holds.
 */
export async function resolveRecipeImages(
  input: ResolveRecipeImagesInput,
  options: ResolveRecipeImagesOptions = {}
): Promise<ResolvedRecipeImages> {
  const orderedSelected = normalizeMainImageOrder(
    input.selectedImages.filter((img) => typeof img.url === 'string' && img.url.trim().length > 0)
  );

  const probePool: ImageCandidate[] = [];
  const seenProbe = new Set<string>();

  for (const img of orderedSelected) {
    const trimmed = img.url.trim();
    if (!seenProbe.has(trimmed)) {
      seenProbe.add(trimmed);
      probePool.push({ url: trimmed, alt: img.caption, source: 'jsonld' });
    }
  }
  for (const cand of input.scrapedCandidates ?? []) {
    const trimmed = cand.url.trim();
    if (!seenProbe.has(trimmed)) {
      seenProbe.add(trimmed);
      probePool.push(cand);
    }
  }

  const verifiedResults =
    probePool.length > 0
      ? await verifyImageCandidatesParallel(probePool, {
          maxCandidates: LIMITS.maxImageCandidatesToProbe,
          timeoutMs: options.probeTimeoutMs ?? TIMEOUTS.imageProbeMs,
          referer: input.referer,
          fetchImpl: options.fetchImpl,
          dnsLookup: options.dnsLookup,
        })
      : [];

  const survivingUrls = new Set(verifiedResults.map((r) => r.url));

  let chosenImages = orderedSelected.filter((img) => survivingUrls.has(img.url.trim()));

  if (chosenImages.length === 0 && input.scrapedCandidates?.length) {
    const rescued = input.scrapedCandidates
      .filter((cand) => survivingUrls.has(cand.url.trim()))
      .slice(0, 4)
      .map((cand, idx) => ({
        url: cand.url.trim(),
        ...(cand.alt ? { caption: cand.alt } : {}),
        isMain: idx === 0,
      }));
    chosenImages = rescued;
  }

  chosenImages = normalizeMainImageOrder(chosenImages);

  // Collect ephemeral images from chosen images + any step images
  const ephemeralQueue: EphemeralImageItem[] = [];
  const queuedUrls = new Set<string>();

  chosenImages.forEach((img, idx) => {
    if (isEphemeralImageUrl(img.url) && !queuedUrls.has(img.url)) {
      queuedUrls.add(img.url);
      ephemeralQueue.push({
        url: img.url,
        suffix: idx === 0 ? 'main' : `step-${idx}`,
      });
    }
  });

  let extraStepIdx = chosenImages.length;
  for (const step of input.steps ?? []) {
    const stepImg = step.imageUrl?.trim();
    if (stepImg && isEphemeralImageUrl(stepImg) && !queuedUrls.has(stepImg)) {
      queuedUrls.add(stepImg);
      ephemeralQueue.push({
        url: stepImg,
        suffix: `step-${Math.max(1, extraStepIdx)}`,
      });
      extraStepIdx += 1;
    }
  }

  const { assets: persistedAssets, urlMap } =
    ephemeralQueue.length > 0
      ? await downloadEphemeralImages(ephemeralQueue, input.slug, {
          timeoutMs: options.downloadTimeoutMs ?? TIMEOUTS.imageDownloadMs,
          referer: input.referer,
          fetchImpl: options.fetchImpl,
          dnsLookup: options.dnsLookup,
        })
      : { assets: [] as PersistedImageAsset[], urlMap: new Map<string, string>() };

  const stepImageRewrites: Record<string, string> = {};
  for (const [original, localUrl] of urlMap.entries()) {
    stepImageRewrites[original] = localUrl;
  }

  // Rewrite persisted ephemeral URLs and drop any ephemeral URL that failed persistence
  const finalizedImages: Array<{ url: string; caption?: string; isMain: boolean }> = [];
  for (const img of chosenImages) {
    if (isEphemeralImageUrl(img.url)) {
      const persistedUrl = urlMap.get(img.url);
      if (persistedUrl) {
        finalizedImages.push({
          ...img,
          url: persistedUrl,
        });
      }
      continue;
    }
    finalizedImages.push(img);
  }

  if (finalizedImages.length > 0) {
    return {
      images: normalizeMainImageOrder(finalizedImages),
      stepImageRewrites,
      persistedAssets,
      fallbackImageUsed: false,
    };
  }

  // Zero valid source images remain -> parallel fallback image search
  const fallbackMatch = await searchFallbackImagesParallel(
    input.title,
    input.imageSearchQueries,
    {
      budgetMs: options.fallbackBudgetMs ?? TIMEOUTS.imageFallbackSearchMs,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    }
  );

  if (fallbackMatch) {
    logInfo('image_fallback_found', {
      source: fallbackMatch.source,
      slug: input.slug,
    });
    return {
      images: [
        {
          url: fallbackMatch.url,
          caption: fallbackMatch.caption,
          isMain: true,
        },
      ],
      stepImageRewrites,
      persistedAssets,
      fallbackImageUsed: true,
    };
  }

  return {
    images: [
      {
        url: '/favicon.svg',
        caption: input.title,
        isMain: true,
      },
    ],
    stepImageRewrites,
    persistedAssets,
    fallbackImageUsed: true,
  };
}
