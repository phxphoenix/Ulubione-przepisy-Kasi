import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  DEFAULT_ALLOWED_GITHUB_USERS,
  DEFAULT_ALLOWED_ORIGINS,
  GITHUB_REPO,
  JINA_USER_AGENT,
  LIMITS,
  LOCALHOST_ORIGIN_RE,
  TIMEOUTS,
} from './constants.js';
import {
  PipelineError,
  type AuthResult,
  type DnsLookupFn,
  type FetchFn,
  type SafeFetchOptions,
  type SafeFetchResult,
} from './types.js';

const POLISH_CHAR_MAP: Record<string, string> = {
  ą: 'a',
  ć: 'c',
  ę: 'e',
  ł: 'l',
  ń: 'n',
  ó: 'o',
  ś: 's',
  ź: 'z',
  ż: 'z',
  Ą: 'a',
  Ć: 'c',
  Ę: 'e',
  Ł: 'l',
  Ń: 'n',
  Ó: 'o',
  Ś: 's',
  Ź: 'z',
  Ż: 'z',
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-goog-api-key',
]);
const REFERER_HEADERS = new Set(['referer']);
const BODY_HEADERS = new Set(['content-type', 'content-length']);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function deleteHeadersCaseInsensitive(
  headers: Record<string, string>,
  names: ReadonlySet<string>
): void {
  for (const key of Object.keys(headers)) {
    if (names.has(key.toLowerCase())) {
      delete headers[key];
    }
  }
}
const SAFE_IMAGE_FILENAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:jpg|jpeg|png|webp|gif)$/;

const IPV4_BLOCKED_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [ipv4ToInt(0, 0, 0, 0), 8],
  [ipv4ToInt(10, 0, 0, 0), 8],
  [ipv4ToInt(100, 64, 0, 0), 10],
  [ipv4ToInt(127, 0, 0, 0), 8],
  [ipv4ToInt(169, 254, 0, 0), 16],
  [ipv4ToInt(172, 16, 0, 0), 12],
  [ipv4ToInt(192, 0, 0, 0), 24],
  [ipv4ToInt(192, 0, 2, 0), 24],
  [ipv4ToInt(192, 168, 0, 0), 16],
  [ipv4ToInt(198, 18, 0, 0), 15],
  [ipv4ToInt(198, 51, 100, 0), 24],
  [ipv4ToInt(203, 0, 113, 0), 24],
  [ipv4ToInt(224, 0, 0, 0), 4],
  [ipv4ToInt(240, 0, 0, 0), 4],
];

function ipv4ToInt(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return null;
    }
    nums.push(num);
  }
  return ipv4ToInt(nums[0]!, nums[1]!, nums[2]!, nums[3]!);
}

function isBlockedIpv4Int(ipInt: number): boolean {
  for (const [network, prefix] of IPV4_BLOCKED_CIDRS) {
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    if ((ipInt & mask) === (network & mask)) {
      return true;
    }
  }
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const clean = rawIp.toLowerCase();
  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const expandHalf = (segment: string): number[] | null => {
    if (!segment) {
      return [];
    }
    const tokens = segment.split(':');
    const result: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) {
          return null;
        }
        const v4 = parseIpv4ToInt(token);
        if (v4 === null) {
          return null;
        }
        result.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) {
          return null;
        }
        result.push(Number.parseInt(token, 16));
      }
    }
    return result;
  };

  if (doubleColonParts.length === 1) {
    const groups = expandHalf(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = expandHalf(doubleColonParts[0]!);
  const right = expandHalf(doubleColonParts[1]!);
  if (!left || !right) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isBlockedIp(ip: string): boolean {
  let clean = ip.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIndex = clean.indexOf('%');
  if (zoneIndex !== -1) {
    clean = clean.slice(0, zoneIndex);
  }

  const version = isIP(clean);
  if (version === 4) {
    const ipInt = parseIpv4ToInt(clean);
    return ipInt === null ? true : isBlockedIpv4Int(ipInt);
  }

  if (version !== 6) {
    return true;
  }

  const g = parseIpv6Groups(clean);
  if (!g) {
    return true;
  }

  const firstFiveZero =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;

  // ::/96 (includes ::/128, ::1/128, and deprecated IPv4-compatible addresses)
  if (firstFiveZero && g[5] === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (firstFiveZero && g[5] === 0xffff) {
    const embeddedV4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isBlockedIpv4Int(embeddedV4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix) and 64:ff9b:1::/48 (NAT64 local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return true;
    }
    if (g[2] === 0x0001) {
      return true;
    }
  }

  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }

  // 2001::/32 (Teredo tunneling)
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return true;
  }

  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 embeds IPv4 in g[1], g[2])
  if (g[0] === 0x2002) {
    const embeddedV4 = (((g[1]! << 16) | g[2]!) >>> 0);
    if (isBlockedIpv4Int(embeddedV4)) {
      return true;
    }
  }

  // fc00::/7 (Unique Local Addresses)
  if ((g[0]! & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local) and fec0::/10 (Site-local)
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((g[0]! & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  const extraRaw = env.ALLOWED_ORIGINS ?? '';
  for (const part of extraRaw.split(',')) {
    const normalized = part.trim().replace(/\/+$/, '');
    if (!normalized || normalized === '*') {
      continue;
    }
    try {
      const parsed = new URL(normalized);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed env origins
    }
  }
  return allowed;
}

export function isAllowedOrigin(
  origin: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!origin) {
    return false;
  }
  const trimmed = origin.trim();
  if (!trimmed || trimmed === '*') {
    return false;
  }
  const isProduction = (env.VERCEL_ENV ?? '').trim().toLowerCase() === 'production';
  if (!isProduction && LOCALHOST_ORIGIN_RE.test(trimmed)) {
    return true;
  }
  return getAllowedOrigins(env).has(trimmed);
}

export function buildCorsHeaders(
  origin: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const headers: Record<string, string> = {
    Vary: 'Origin',
  };

  if (origin && isAllowedOrigin(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin.trim();
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }

  return headers;
}

export function extractBearerToken(request: Request): string | null {
  const raw = request.headers.get('authorization');
  if (!raw) {
    return null;
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  const token = match?.[1]?.trim() ?? '';
  return token.length > 0 ? token : null;
}

export function timingSafeSecretEqual(presented: string, expected: string): boolean {
  const digestA = createHash('sha256').update(presented, 'utf8').digest();
  const digestB = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function getAllowedGithubUsers(env: NodeJS.ProcessEnv): Set<string> {
  const raw = env.ALLOWED_GITHUB_USERS ?? '';
  const entries = raw
    .split(',')
    .map((user) => user.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) {
    return new Set(DEFAULT_ALLOWED_GITHUB_USERS.map((u) => u.toLowerCase()));
  }
  return new Set(entries);
}

export async function authorizeRequest(
  request: Request,
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
  } = {}
): Promise<AuthResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUTS.authMs;

  const token = extractBearerToken(request);
  if (!token) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Brak lub nieprawidłowy token autoryzacji (Bearer).',
    };
  }

  const configuredApiKey = env.RECIPE_API_KEY?.trim();
  if (configuredApiKey && timingSafeSecretEqual(token, configuredApiKey)) {
    return {
      authorized: true,
      method: 'api_key',
    };
  }

  const ghHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_REPO.apiVersion,
    'User-Agent': JINA_USER_AGENT,
  };

  let userRes: Response;
  try {
    userRes = await fetchImpl(`${GITHUB_REPO.apiBaseUrl}/user`, {
      method: 'GET',
      headers: ghHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return {
      authorized: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Nie udało się zweryfikować tokenu w GitHub API.',
    };
  }

  if (userRes.status === 401) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Nieprawidłowy lub wygasły token GitHub.',
    };
  }

  if (!userRes.ok) {
    return {
      authorized: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Token GitHub nie posiada wymaganych uprawnień.',
    };
  }

  let login = '';
  try {
    const userData = (await userRes.json()) as { login?: unknown };
    login = typeof userData.login === 'string' ? userData.login.trim() : '';
  } catch {
    login = '';
  }

  if (!login) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Nie udało się odczytać tożsamości konta GitHub.',
    };
  }

  const allowedUsers = getAllowedGithubUsers(env);
  if (allowedUsers.has(login.toLowerCase())) {
    return {
      authorized: true,
      method: 'github_allowlist',
      githubLogin: login,
      callerGithubPat: token,
    };
  }

  try {
    const repoRes = await fetchImpl(
      `${GITHUB_REPO.apiBaseUrl}/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}`,
      {
        method: 'GET',
        headers: ghHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (repoRes.ok) {
      const repoData = (await repoRes.json()) as {
        permissions?: { push?: unknown; admin?: unknown };
      };
      if (repoData.permissions?.push === true || repoData.permissions?.admin === true) {
        return {
          authorized: true,
          method: 'github_repo_push',
          githubLogin: login,
          callerGithubPat: token,
        };
      }
    }
  } catch {
    // Fall through to fail-closed 403
  }

  return {
    authorized: false,
    status: 403,
    code: 'FORBIDDEN',
    message: 'Konto GitHub nie ma uprawnień do dodawania przepisów w tym repozytorium.',
  };
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
};

export async function validatePublicHttpUrl(
  rawUrl: string,
  options: { dnsLookup?: DnsLookupFn } = {}
): Promise<URL> {
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Adres URL jest nieprawidłowy lub niedozwolony.',
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Dozwolone są wyłącznie publiczne adresy HTTP oraz HTTPS.',
    });
  }

  if (parsed.username || parsed.password) {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Adresy URL zawierające dane logowania są niedozwolone.',
    });
  }

  let hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home.arpa')
  ) {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Adresy lokalne i wewnętrzne są zablokowane ze względów bezpieczeństwa.',
    });
  }

  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Prywatne i zarezerwowane adresy IP są zablokowane.',
      });
    }
    return parsed;
  }

  if (!hostname.includes('.')) {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Wymagana jest pełna publiczna nazwa domeny.',
    });
  }

  let records;
  try {
    records = await dnsLookup(hostname);
  } catch {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Nie udało się rozwiązać adresu DNS docelowej domeny.',
    });
  }

  if (!records || records.length === 0) {
    throw new PipelineError({
      status: 400,
      code: 'BLOCKED_URL',
      message: 'Docelowa domena nie posiada publicznych rekordów DNS.',
    });
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Domena wskazuje na prywatny lub zablokowany adres IP.',
      });
    }
  }

  return parsed;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? LIMITS.maxRedirects;
  const timeoutMs = options.timeoutMs ?? TIMEOUTS.directFetchMs;
  let currentUrl = rawUrl;
  let currentMethod = options.method ?? 'GET';
  let currentBody = options.body;
  const currentHeaders: Record<string, string> | undefined = options.headers
    ? { ...options.headers }
    : undefined;
  let redirectCount = 0;

  while (true) {
    const validatedUrl = await validatePublicHttpUrl(currentUrl, {
      dnsLookup: options.dnsLookup,
    });

    const response = await fetchImpl(validatedUrl.toString(), {
      method: currentMethod,
      headers: currentHeaders ? { ...currentHeaders } : undefined,
      body: currentBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return {
        response,
        finalUrl: validatedUrl.toString(),
        redirectCount,
      };
    }

    const location = response.headers.get('location');
    if (!location) {
      return {
        response,
        finalUrl: validatedUrl.toString(),
        redirectCount,
      };
    }

    if (response.body) {
      response.body.cancel().catch(() => {});
    }

    redirectCount += 1;
    if (redirectCount > maxRedirects) {
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Przekroczono maksymalną liczbę przekierowań adresu URL.',
      });
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, validatedUrl);
    } catch {
      throw new PipelineError({
        status: 400,
        code: 'BLOCKED_URL',
        message: 'Serwer zwrócił nieprawidłowy adres przekierowania.',
      });
    }

    if (currentHeaders) {
      if (nextUrl.origin !== validatedUrl.origin) {
        deleteHeadersCaseInsensitive(currentHeaders, CROSS_ORIGIN_CREDENTIAL_HEADERS);
      }
      if (validatedUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
        deleteHeadersCaseInsensitive(currentHeaders, REFERER_HEADERS);
      }
    }

    if (
      (response.status === 301 || response.status === 302 || response.status === 303) &&
      currentMethod !== 'GET' &&
      currentMethod !== 'HEAD'
    ) {
      currentMethod = 'GET';
      currentBody = undefined;
      if (currentHeaders) {
        deleteHeadersCaseInsensitive(currentHeaders, BODY_HEADERS);
      }
    }

    currentUrl = nextUrl.toString();
  }
}

async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null,
  fallbackArrayBuffer: () => Promise<ArrayBuffer>,
  contentLengthHeader: string | null,
  maxBytes: number,
  errorMessage: string
): Promise<Uint8Array> {
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      if (body) {
        body.cancel().catch(() => {});
      }
      throw new PipelineError({
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: errorMessage,
      });
    }
  }

  if (!body) {
    const buffer = new Uint8Array(await fallbackArrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new PipelineError({
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: errorMessage,
      });
    }
    return buffer;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PipelineError({
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: errorMessage,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readResponseBufferWithLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  return readStreamWithLimit(
    response.body,
    () => response.arrayBuffer(),
    response.headers.get('content-length'),
    maxBytes,
    `Odpowiedź serwera przekracza maksymalny limit ${maxBytes} bajtów.`
  );
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number
): Promise<string> {
  const bytes = await readResponseBufferWithLimit(response, maxBytes);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export async function readJsonBodyWithLimit<T = unknown>(
  request: Request,
  maxBytes: number = LIMITS.maxRequestBodyBytes
): Promise<T> {
  const bytes = await readStreamWithLimit(
    request.body,
    () => request.arrayBuffer(),
    request.headers.get('content-length'),
    maxBytes,
    'Rozmiar żądania przekracza dozwolony limit 64 KB.'
  );

  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim();
  if (!text) {
    throw new PipelineError({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Treść żądania JSON nie może być pusta.',
    });
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new PipelineError({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Nieprawidłowy format JSON w treści żądania.',
    });
  }
}

export function sanitizeSlug(
  raw: string,
  maxLength: number = LIMITS.maxSlugLength
): string {
  const mapped = Array.from(raw)
    .map((ch) => POLISH_CHAR_MAP[ch] ?? ch)
    .join('');

  const normalized = mapped
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');

  return SLUG_RE.test(normalized) ? normalized : '';
}

export function isValidSlug(slug: string): boolean {
  return (
    slug.length > 0 &&
    slug.length <= LIMITS.maxSlugLength &&
    SLUG_RE.test(slug)
  );
}

export function isSafeImageFilename(filename: string): boolean {
  if (!filename || filename.length > 120) {
    return false;
  }
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return false;
  }
  return SAFE_IMAGE_FILENAME_RE.test(filename);
}
