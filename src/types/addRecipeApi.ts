import type { Recipe } from './recipe';

export type AddRecipeMode = 'url' | 'text';

export type AddRecipeApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'INVALID_URL'
  | 'INVALID_TEXT'
  | 'INVALID_REQUEST'
  | 'BLOCKED_URL'
  | 'PAYLOAD_TOO_LARGE'
  | 'SCRAPE_BLOCKED'
  | 'AI_NOT_CONFIGURED'
  | 'AI_PROVIDER_FAILED'
  | 'GITHUB_NOT_CONFIGURED'
  | 'GITHUB_WRITE_FORBIDDEN'
  | 'GITHUB_WRITE_FAILED'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'UNKNOWN';

export type ScrapeStrategy =
  | 'direct_jsonld'
  | 'direct_html'
  | 'jina'
  | 'paste_text'
  | 'blocked';

export type AiProviderName =
  | 'vercel-ai-gateway'
  | 'openrouter'
  | 'groq'
  | 'gemini';

export interface AddRecipeUrlRequest {
  mode: 'url';
  url: string;
}

export interface AddRecipeTextRequest {
  mode: 'text';
  recipeText: string;
  sourceUrl?: string;
}

export type AddRecipeApiRequest = AddRecipeUrlRequest | AddRecipeTextRequest;

export interface AddRecipeApiSuccessResponse {
  recipe: Recipe;
  previewRecipe: Recipe;
  commitSha: string;
  provider: AiProviderName;
  model: string;
  scrapeStrategy: ScrapeStrategy;
  durationMs: number;
  imagesPersistedCount: number;
  fallbackImageUsed: boolean;
}

export interface AddRecipeApiErrorResponse {
  code: AddRecipeApiErrorCode;
  message: string;
  sourceUrl?: string;
  retryable?: boolean;
  details?: string;
  recipe?: Recipe;
}
