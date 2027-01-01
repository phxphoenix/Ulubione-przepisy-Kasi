import type {
  AddRecipeApiErrorCode,
  AiProviderName,
  ScrapeStrategy,
} from '../types/addRecipeApi.js';
import type { Recipe, VideoPlatform } from '../types/recipe.js';

export type AuthMethod = 'api_key' | 'github_allowlist' | 'github_repo_push';

export interface AuthContext {
  authorized: true;
  method: AuthMethod;
  githubLogin?: string;
  callerGithubPat?: string;
}

export interface AuthFailure {
  authorized: false;
  status: 401 | 403;
  code: 'UNAUTHORIZED' | 'FORBIDDEN';
  message: string;
}

export type AuthResult = AuthContext | AuthFailure;

export interface DnsLookupEntry {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupEntry[]>;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: BodyInit | null;
  timeoutMs?: number;
  maxRedirects?: number;
  fetchImpl?: FetchFn;
  dnsLookup?: DnsLookupFn;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirectCount: number;
}

export interface ImageCandidate {
  url: string;
  alt?: string;
  source: 'jsonld' | 'og' | 'dom' | 'jina' | 'fallback';
  score?: number;
}

export interface VideoCandidate {
  url: string;
  platform: VideoPlatform;
  embedUrl: string;
  title?: string;
  source: string;
}

export interface ScrapedPageData {
  sourceUrl: string;
  finalUrl: string;
  sourceDomain: string;
  strategy: ScrapeStrategy;
  title?: string;
  description?: string;
  jsonLdRecipe?: Record<string, unknown> | null;
  articleText: string;
  imageCandidates: ImageCandidate[];
  videoCandidates: VideoCandidate[];
  blockedReason?: string;
}

export type ImageVerificationStatus = 'verified' | 'inconclusive' | 'rejected';

export interface VerifiedImageResult {
  url: string;
  status: ImageVerificationStatus;
  contentType?: string;
  width?: number;
  height?: number;
  bytes?: number;
  reason?: string;
}

export interface PersistedImageAsset {
  repoPath: string;
  publicUrl: string;
  originalUrl: string;
  contentType: string;
  base64Content: string;
  sizeBytes: number;
}

export interface AiAttemptTelemetry {
  provider: AiProviderName;
  model: string;
  status?: number;
  error?: string;
  durationMs: number;
}

export interface AiGenerationResult {
  rawDraft: Record<string, unknown>;
  provider: AiProviderName;
  model: string;
  attempts: AiAttemptTelemetry[];
}

export interface CommitRecipeResult {
  commitSha: string;
  recipePath: string;
  committedImagePaths: string[];
}

export class PipelineError extends Error {
  readonly status: number;
  readonly code: AddRecipeApiErrorCode;
  readonly sourceUrl?: string;
  readonly retryable?: boolean;
  readonly details?: string;
  readonly recipe?: Recipe;

  constructor(options: {
    status: number;
    code: AddRecipeApiErrorCode;
    message: string;
    sourceUrl?: string;
    retryable?: boolean;
    details?: string;
    recipe?: Recipe;
  }) {
    super(options.message);
    this.name = 'PipelineError';
    this.status = options.status;
    this.code = options.code;
    this.sourceUrl = options.sourceUrl;
    this.retryable = options.retryable;
    this.details = options.details;
    this.recipe = options.recipe;
  }
}
