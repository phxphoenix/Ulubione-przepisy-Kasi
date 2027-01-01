import type {
  AddRecipeApiErrorCode,
  AddRecipeApiErrorResponse,
  AddRecipeApiRequest,
  AddRecipeApiSuccessResponse,
} from '../types/addRecipeApi';
import type { Recipe } from '../types/recipe';

export const VERCEL_PRODUCTION_ORIGIN =
  'https://ulubione-przepisy-kasi.vercel.app';

const GITHUB_PAGES_HOSTNAME = 'phxphoenix.github.io';
const DEFAULT_API_PATH = '/api/add-recipe';
const DEFAULT_TIMEOUT_MS = 65_000;

const KNOWN_ERROR_CODES = new Set<AddRecipeApiErrorCode>([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INVALID_URL',
  'INVALID_TEXT',
  'INVALID_REQUEST',
  'BLOCKED_URL',
  'PAYLOAD_TOO_LARGE',
  'SCRAPE_BLOCKED',
  'AI_NOT_CONFIGURED',
  'AI_PROVIDER_FAILED',
  'GITHUB_NOT_CONFIGURED',
  'GITHUB_WRITE_FORBIDDEN',
  'GITHUB_WRITE_FAILED',
  'NETWORK',
  'TIMEOUT',
  'UNKNOWN',
]);

const FALLBACK_ELIGIBLE_CODES = new Set<AddRecipeApiErrorCode>([
  'NETWORK',
  'TIMEOUT',
  'AI_PROVIDER_FAILED',
  'AI_NOT_CONFIGURED',
  'GITHUB_NOT_CONFIGURED',
]);

const FALLBACK_ELIGIBLE_STATUSES = new Set<number>([402, 502, 503, 504]);

export interface RecipeApiErrorOptions {
  code: AddRecipeApiErrorCode;
  status?: number;
  sourceUrl?: string;
  retryable?: boolean;
  recipe?: Recipe;
  details?: string;
}

export class RecipeApiError extends Error {
  readonly code: AddRecipeApiErrorCode;
  readonly status?: number;
  readonly sourceUrl?: string;
  readonly retryable: boolean;
  readonly recipe?: Recipe;
  readonly details?: string;

  constructor(message: string, options: RecipeApiErrorOptions) {
    super(message);
    this.name = 'RecipeApiError';
    this.code = options.code;
    this.status = options.status;
    this.sourceUrl = options.sourceUrl;
    this.retryable = options.retryable ?? false;
    this.recipe = options.recipe;
    this.details = options.details;
  }
}

export interface ResolveApiUrlOptions {
  envUrl?: string;
  hostname?: string;
}

function readPublicRecipeApiUrl(): string {
  const env = import.meta.env as Record<string, unknown> | undefined;
  const raw = env?.PUBLIC_RECIPE_API_URL;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function resolveAddRecipeApiUrl(
  options?: ResolveApiUrlOptions
): string {
  const configuredEnvUrl =
    options?.envUrl !== undefined
      ? options.envUrl.trim()
      : readPublicRecipeApiUrl();

  if (configuredEnvUrl) {
    return configuredEnvUrl;
  }

  const hostname =
    options?.hostname ??
    (typeof window !== 'undefined' ? window.location.hostname : '');

  if (hostname === GITHUB_PAGES_HOSTNAME) {
    return `${VERCEL_PRODUCTION_ORIGIN}${DEFAULT_API_PATH}`;
  }

  return DEFAULT_API_PATH;
}

export function isFallbackEligibleApiError(error: unknown): boolean {
  if (!(error instanceof RecipeApiError)) {
    return false;
  }

  if (FALLBACK_ELIGIBLE_CODES.has(error.code)) {
    return true;
  }

  return (
    typeof error.status === 'number' &&
    FALLBACK_ELIGIBLE_STATUSES.has(error.status)
  );
}

function inferErrorCodeFromStatus(status: number): AddRecipeApiErrorCode {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 400:
      return 'INVALID_REQUEST';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 422:
      return 'SCRAPE_BLOCKED';
    case 402:
    case 502:
    case 503:
      return 'AI_PROVIDER_FAILED';
    case 504:
      return 'TIMEOUT';
    default:
      return 'UNKNOWN';
  }
}

function defaultErrorMessageForStatus(status: number): string {
  switch (status) {
    case 401:
      return 'Błąd autoryzacji (401): Token GitHub jest nieprawidłowy lub wygasł. Zaktualizuj go w ustawieniach.';
    case 403:
      return 'Brak uprawnień (403) do dodawania przepisów na tym koncie. Sprawdź token w ustawieniach.';
    case 413:
      return 'Wysłany tekst przepisu jest zbyt długi. Skróć go i spróbuj ponownie.';
    case 422:
      return 'Ta strona blokuje automatyczne pobieranie. Możesz wkleić tekst przepisu ręcznie.';
    case 402:
    case 502:
    case 503:
      return 'Szybkie API generowania przepisów jest chwilowo niedostępne. Możesz uruchomić tryb awaryjny GitHub Actions.';
    case 504:
      return 'Przekroczono limit czasu odpowiedzi serwera AI. Spróbuj ponownie lub użyj trybu awaryjnego GitHub Actions.';
    default:
      return `Nie udało się wygenerować przepisu (HTTP ${status}).`;
  }
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function parseApiErrorCode(
  raw: unknown,
  status: number
): AddRecipeApiErrorCode {
  if (
    typeof raw === 'string' &&
    KNOWN_ERROR_CODES.has(raw as AddRecipeApiErrorCode)
  ) {
    return raw as AddRecipeApiErrorCode;
  }
  return inferErrorCodeFromStatus(status);
}

export async function submitRecipeToApi(
  request: AddRecipeApiRequest,
  token: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<AddRecipeApiSuccessResponse> {
  const trimmedToken = token.trim();
  const requestSourceUrl =
    request.mode === 'url' ? request.url : request.sourceUrl;

  if (!trimmedToken) {
    throw new RecipeApiError(
      'Brak tokenu GitHub. Wklej Fine-Grained Personal Access Token w ustawieniach lub otwórz Magic Link na tym urządzeniu.',
      {
        code: 'UNAUTHORIZED',
        status: 401,
        sourceUrl: requestSourceUrl,
        retryable: false,
      }
    );
  }

  const endpoint = resolveAddRecipeApiUrl();
  const controller = new AbortController();
  const timeoutHandle = globalThis.setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${trimmedToken}`,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      throw new RecipeApiError(
        'Przekroczono czas oczekiwania na odpowiedź serwera AI. Spróbuj ponownie lub uruchom tryb awaryjny GitHub Actions.',
        {
          code: 'TIMEOUT',
          sourceUrl: requestSourceUrl,
          retryable: true,
        }
      );
    }

    const details = error instanceof Error ? error.message : String(error);
    throw new RecipeApiError(
      'Brak połączenia z szybkim API generowania przepisów. Sprawdź internet lub użyj trybu awaryjnego GitHub Actions.',
      {
        code: 'NETWORK',
        sourceUrl: requestSourceUrl,
        retryable: true,
        details,
      }
    );
  } finally {
    globalThis.clearTimeout(timeoutHandle);
  }

  let parsedBody: unknown = null;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = null;
  }

  if (!response.ok) {
    const errorBody =
      parsedBody && typeof parsedBody === 'object'
        ? (parsedBody as Partial<AddRecipeApiErrorResponse>)
        : null;

    const code = parseApiErrorCode(errorBody?.code, response.status);
    const message =
      typeof errorBody?.message === 'string' && errorBody.message.trim()
        ? errorBody.message.trim()
        : defaultErrorMessageForStatus(response.status);
    const retryable =
      typeof errorBody?.retryable === 'boolean'
        ? errorBody.retryable
        : response.status >= 500 ||
          response.status === 402 ||
          response.status === 429;

    throw new RecipeApiError(message, {
      code,
      status: response.status,
      sourceUrl: errorBody?.sourceUrl ?? requestSourceUrl,
      retryable,
      recipe: errorBody?.recipe,
      details: errorBody?.details,
    });
  }

  if (
    !parsedBody ||
    typeof parsedBody !== 'object' ||
    !('recipe' in parsedBody) ||
    !(parsedBody as Partial<AddRecipeApiSuccessResponse>).recipe
  ) {
    throw new RecipeApiError(
      'Serwer zwrócił nieprawidłową odpowiedź przepisu.',
      {
        code: 'UNKNOWN',
        status: response.status,
        sourceUrl: requestSourceUrl,
        retryable: true,
      }
    );
  }

  return parsedBody as AddRecipeApiSuccessResponse;
}
