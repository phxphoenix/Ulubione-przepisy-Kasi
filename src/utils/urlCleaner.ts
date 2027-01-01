export const TRACKING_QUERY_PARAMS = [
  'fbclid',
  'gclid',
  'igsh',
  'igshid',
  'si',
  'ref',
  'mc_cid',
  'mc_eid',
] as const;

const TRACKING_PARAM_SET = new Set<string>(TRACKING_QUERY_PARAMS);
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;
const HTTP_URL_PREFIX_RE = /https?:\/\//gi;

export type UrlCleanFailureReason =
  | 'EMPTY'
  | 'UNSUPPORTED_PROTOCOL'
  | 'MULTIPLE_URLS'
  | 'INVALID_FORMAT'
  | 'INVALID_HOST';

export interface UrlCleanResult {
  valid: boolean;
  normalizedUrl?: string;
  strippedParams?: string[];
  reason?: UrlCleanFailureReason;
  error?: string;
}

export function isTrackingQueryParam(paramName: string): boolean {
  const lower = paramName.toLowerCase();
  return lower.startsWith('utm_') || TRACKING_PARAM_SET.has(lower);
}

function cleanSingleUrl(candidate: string): UrlCleanResult {
  if (/\s/.test(candidate)) {
    return {
      valid: false,
      reason: 'INVALID_FORMAT',
      error: 'Nieprawidłowy format adresu URL. Usuń zbędne spacje z linku.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      reason: 'INVALID_FORMAT',
      error:
        'Nieprawidłowy format adresu URL. Adres musi zaczynać się od https:// lub http://.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: 'UNSUPPORTED_PROTOCOL',
      error: 'Obsługiwane są wyłącznie adresy http:// oraz https://.',
    };
  }

  const hostname = parsed.hostname;
  const isBracketedIpv6 = hostname.startsWith('[') && hostname.endsWith(']');
  if (
    !hostname ||
    (!isBracketedIpv6 &&
      (!hostname.includes('.') || hostname.startsWith('.') || hostname.endsWith('.')))
  ) {
    return {
      valid: false,
      reason: 'INVALID_HOST',
      error: 'Podaj pełny adres strony internetowej (np. https://www.kwestiasmaku.com/...).',
    };
  }

  const strippedParams: string[] = [];
  const keys = Array.from(parsed.searchParams.keys());
  for (const key of keys) {
    if (isTrackingQueryParam(key)) {
      parsed.searchParams.delete(key);
      strippedParams.push(key);
    }
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    strippedParams,
  };
}

export function cleanRecipeUrl(rawUrl: string): UrlCleanResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      valid: false,
      reason: 'EMPTY',
      error: 'Wklej adres URL strony z przepisem.',
    };
  }

  const schemeMatch = SCHEME_PREFIX_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]?.toLowerCase() ?? '';
    if (scheme !== 'http' && scheme !== 'https') {
      return {
        valid: false,
        reason: 'UNSUPPORTED_PROTOCOL',
        error: 'Obsługiwane są wyłącznie adresy http:// oraz https://.',
      };
    }
  }

  const matches = Array.from(trimmed.matchAll(HTTP_URL_PREFIX_RE));
  if (matches.length === 0) {
    return {
      valid: false,
      reason: 'INVALID_FORMAT',
      error:
        'Nieprawidłowy format adresu URL. Adres musi zaczynać się od https:// lub http://.',
    };
  }

  const firstIndex = matches[0]?.index ?? -1;
  if (firstIndex !== 0) {
    return {
      valid: false,
      reason: 'INVALID_FORMAT',
      error:
        'Nieprawidłowy format adresu URL. Adres musi zaczynać się od https:// lub http://.',
    };
  }

  if (matches.length === 1) {
    return cleanSingleUrl(trimmed);
  }

  const segments: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]?.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1]?.index ?? trimmed.length) : trimmed.length;
    const part = trimmed.slice(start, end).trim();
    if (part) {
      segments.push(part);
    }
  }

  const cleanedSegments = segments.map((segment) => cleanSingleUrl(segment));
  if (cleanedSegments.some((res) => !res.valid || !res.normalizedUrl)) {
    return {
      valid: false,
      reason: 'INVALID_FORMAT',
      error: 'Nieprawidłowy format wklejonego adresu URL.',
    };
  }

  const firstCleaned = cleanedSegments[0]!;
  const allIdentical = cleanedSegments.every(
    (res) => res.normalizedUrl === firstCleaned.normalizedUrl
  );

  if (!allIdentical) {
    return {
      valid: false,
      reason: 'MULTIPLE_URLS',
      error: 'Wykryto kilka różnych linków w jednym polu. Wklej jeden adres przepisu.',
    };
  }

  const allStripped = Array.from(
    new Set(cleanedSegments.flatMap((res) => res.strippedParams ?? []))
  );

  return {
    valid: true,
    normalizedUrl: firstCleaned.normalizedUrl,
    strippedParams: allStripped,
  };
}
