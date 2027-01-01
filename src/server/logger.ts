const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'token',
  'apikey',
  'secret',
  'recipetext',
  'password',
  'cookie',
  'setcookie',
  'xgoogapikey',
  'credential',
  'credentials',
  'privatekey',
  'accesstoken',
  'refreshtoken',
  'callergithubpat',
]);

const SENSITIVE_KEY_SUBSTRINGS = [
  'authorization',
  'token',
  'apikey',
  'secret',
  'recipetext',
  'password',
  'cookie',
  'credential',
];

const SECRET_VALUE_RE =
  /(?:^|[\s=:"'])(?:Bearer\s+\S+|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|jina_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/i;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEY_EXACT.has(normalized)) {
    return true;
  }
  return SENSITIVE_KEY_SUBSTRINGS.some((sub) => normalized.includes(sub));
}

function sanitizeString(value: string): string {
  if (SECRET_VALUE_RE.test(value)) {
    return REDACTED;
  }
  return value;
}

export function redactLogData(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return sanitizeString(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
    };
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    return value.map((item) => redactLogData(item, seen));
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(record)) {
      if (isSensitiveKey(key)) {
        output[key] = REDACTED;
      } else {
        output[key] = redactLogData(entryValue, seen);
      }
    }
    return output;
  }

  return String(value);
}

function emitLog(level: 'info' | 'error', event: string, fields: Record<string, unknown> = {}): void {
  const payload = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...(redactLogData(fields) as Record<string, unknown>),
  };

  const line = JSON.stringify(payload);
  if (level === 'error') {
    console.error(line);
  } else {
    console.info(line);
  }
}

export function logInfo(event: string, fields: Record<string, unknown> = {}): void {
  emitLog('info', event, fields);
}

export function logError(event: string, fields: Record<string, unknown> = {}): void {
  emitLog('error', event, fields);
}
