import type { Recipe } from '../types/recipe.js';
import { GITHUB_REPO, JINA_USER_AGENT, TIMEOUTS } from './constants.js';
import { isSafeImageFilename, isValidSlug } from './security.js';
import {
  PipelineError,
  type CommitRecipeResult,
  type FetchFn,
  type PersistedImageAsset,
} from './types.js';

export interface GithubRepoConfig {
  owner?: string;
  repo?: string;
  branch?: string;
  apiBaseUrl?: string;
  recipesDirPath?: string;
  imagesDirPath?: string;
}

export interface FetchExistingRecipeFilesOptions {
  token?: string;
  repo?: GithubRepoConfig;
  fetchImpl?: FetchFn;
  timeoutMs?: number;
}

export interface CommitRecipeAtomicallyParams {
  recipe: Recipe;
  persistedImages?: readonly PersistedImageAsset[];
  token: string;
  commitMessage?: string;
  repo?: GithubRepoConfig;
  fetchImpl?: FetchFn;
  timeoutMs?: number;
}

function resolveRepoConfig(repo: GithubRepoConfig = {}) {
  return {
    owner: repo.owner?.trim() || GITHUB_REPO.owner,
    repo: repo.repo?.trim() || GITHUB_REPO.repo,
    branch: repo.branch?.trim() || GITHUB_REPO.branch,
    apiBaseUrl: (repo.apiBaseUrl?.trim() || GITHUB_REPO.apiBaseUrl).replace(/\/+$/, ''),
    recipesDirPath: (repo.recipesDirPath?.trim() || GITHUB_REPO.recipesDirPath).replace(/^\/+|\/+$/g, ''),
    imagesDirPath: (repo.imagesDirPath?.trim() || GITHUB_REPO.imagesDirPath).replace(/^\/+|\/+$/g, ''),
  };
}

function buildGithubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_REPO.apiVersion,
    'User-Agent': JINA_USER_AGENT,
  };
  if (token && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

function encodeRepoPath(repoPath: string): string {
  return repoPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function createForbiddenError(recipe: Recipe): PipelineError {
  return new PipelineError({
    status: 403,
    code: 'GITHUB_WRITE_FORBIDDEN',
    message:
      'Brak uprawnień zapisu do repozytorium GitHub. Nadaj tokenowi uprawnienie Contents: Read and write lub ustaw serwerowy GITHUB_TOKEN na Vercel.',
    retryable: false,
    recipe,
  });
}

function createWriteFailedError(details: string): PipelineError {
  return new PipelineError({
    status: 502,
    code: 'GITHUB_WRITE_FAILED',
    message: 'Nie udało się zapisać przepisu w repozytorium GitHub.',
    retryable: true,
    details,
  });
}

export async function fetchExistingRecipeFiles(
  options: FetchExistingRecipeFilesOptions = {}
): Promise<string[]> {
  const cfg = resolveRepoConfig(options.repo);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUTS.githubApiMs;
  const url = `${cfg.apiBaseUrl}/repos/${cfg.owner}/${cfg.repo}/contents/${encodeRepoPath(cfg.recipesDirPath)}?ref=${encodeURIComponent(cfg.branch)}`;

  const requestWithToken = async (token?: string): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        method: 'GET',
        headers: buildGithubHeaders(token),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw createWriteFailedError('github_list_network_error');
    }
  };

  const hasToken = Boolean(options.token?.trim());
  let response = await requestWithToken(options.token);

  if (hasToken && response.status === 403) {
    response = await requestWithToken(undefined);
  }

  if (response.status === 404) {
    return [];
  }

  if (!response.ok) {
    throw createWriteFailedError(`github_list_http_${response.status}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw createWriteFailedError('github_list_invalid_json');
  }

  if (!Array.isArray(data)) {
    return [];
  }

  return data
    .filter((entry): entry is { name: string; type?: string } => {
      if (!entry || typeof entry !== 'object') {
        return false;
      }
      const item = entry as { name?: unknown; type?: unknown };
      return (
        typeof item.name === 'string' &&
        item.name.toLowerCase().endsWith('.json') &&
        (item.type === undefined || item.type === 'file')
      );
    })
    .map((entry) => entry.name);
}

function validatePersistedImages(
  images: readonly PersistedImageAsset[],
  imagesDirPath: string
): void {
  const expectedPrefix = `${imagesDirPath}/`;
  for (const img of images) {
    if (
      !img.repoPath ||
      img.repoPath.includes('..') ||
      img.repoPath.includes('\\') ||
      !img.repoPath.startsWith(expectedPrefix)
    ) {
      throw new PipelineError({
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'Nieprawidłowa ścieżka zapisu pliku obrazu.',
      });
    }
    const filename = img.repoPath.slice(expectedPrefix.length);
    if (!isSafeImageFilename(filename)) {
      throw new PipelineError({
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'Nieprawidłowa nazwa pliku obrazu.',
      });
    }
  }
}

async function githubJsonRequest<T>(params: {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  token: string;
  body?: Record<string, unknown>;
  recipe: Recipe;
  fetchImpl: FetchFn;
  timeoutMs: number;
  stepName: string;
  allowConflict?: boolean;
}): Promise<{ ok: true; data: T } | { ok: false; conflict: true; status: number }> {
  const headers: Record<string, string> = {
    ...buildGithubHeaders(params.token),
    ...(params.body ? { 'Content-Type': 'application/json' } : {}),
  };

  let response: Response;
  try {
    response = await params.fetchImpl(params.url, {
      method: params.method,
      headers,
      ...(params.body ? { body: JSON.stringify(params.body) } : {}),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch {
    throw createWriteFailedError(`${params.stepName}_network_error`);
  }

  if (response.status === 403) {
    throw createForbiddenError(params.recipe);
  }

  if (params.allowConflict && (response.status === 409 || response.status === 422)) {
    return { ok: false, conflict: true, status: response.status };
  }

  if (!response.ok) {
    throw createWriteFailedError(`${params.stepName}_http_${response.status}`);
  }

  try {
    const data = (await response.json()) as T;
    return { ok: true, data };
  } catch {
    throw createWriteFailedError(`${params.stepName}_invalid_json`);
  }
}

export async function commitRecipeAtomically(
  params: CommitRecipeAtomicallyParams
): Promise<CommitRecipeResult> {
  const { recipe, token } = params;
  const persistedImages = params.persistedImages ?? [];
  const cfg = resolveRepoConfig(params.repo);
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? TIMEOUTS.githubApiMs;

  if (!isValidSlug(recipe.slug)) {
    throw new PipelineError({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Nieprawidłowy identyfikator (slug) przepisu.',
    });
  }

  validatePersistedImages(persistedImages, cfg.imagesDirPath);

  if (!token || !token.trim()) {
    throw new PipelineError({
      status: 503,
      code: 'GITHUB_NOT_CONFIGURED',
      message: 'Brak tokenu GitHub do zapisu przepisu.',
    });
  }

  const recipePath = `${cfg.recipesDirPath}/${recipe.slug}.json`;
  const commitMessage =
    params.commitMessage?.trim() || `feat(recipes): add ${recipe.slug}`;
  const recipeJsonBase64 = Buffer.from(
    `${JSON.stringify(recipe, null, 2)}\n`,
    'utf8'
  ).toString('base64');

  // Case 1: JSON-only commit via GitHub Contents API PUT
  if (persistedImages.length === 0) {
    const putUrl = `${cfg.apiBaseUrl}/repos/${cfg.owner}/${cfg.repo}/contents/${encodeRepoPath(recipePath)}`;
    const result = await githubJsonRequest<{ commit?: { sha?: string } }>({
      url: putUrl,
      method: 'PUT',
      token,
      body: {
        message: commitMessage,
        content: recipeJsonBase64,
        branch: cfg.branch,
      },
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_contents_put',
    });

    if (!result.ok) {
      throw createWriteFailedError(`github_contents_put_http_${result.status}`);
    }

    const commitSha = result.data.commit?.sha?.trim();
    if (!commitSha) {
      throw createWriteFailedError('github_contents_put_missing_sha');
    }

    return {
      commitSha,
      recipePath,
      committedImagePaths: [],
    };
  }

  // Case 2: JSON + binary image(s) via GitHub Git Data API (single atomic commit + 1 retry on 409/422)
  const repoApiBase = `${cfg.apiBaseUrl}/repos/${cfg.owner}/${cfg.repo}`;
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeURIComponent(cfg.branch)}`;
  const refsPatchUrl = `${repoApiBase}/git/refs/heads/${encodeURIComponent(cfg.branch)}`;

  let cachedTreeBlobs: Array<{ path: string; sha: string }> | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 1. GET current branch HEAD commit SHA
    const refRes = await githubJsonRequest<{ object?: { sha?: string } }>({
      url: refUrl,
      method: 'GET',
      token,
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_git_get_ref',
    });
    if (!refRes.ok) {
      throw createWriteFailedError(`github_git_get_ref_http_${refRes.status}`);
    }
    const headSha = refRes.data.object?.sha?.trim();
    if (!headSha) {
      throw createWriteFailedError('github_git_get_ref_missing_sha');
    }

    // 2. GET HEAD commit tree SHA
    const commitRes = await githubJsonRequest<{ tree?: { sha?: string } }>({
      url: `${repoApiBase}/git/commits/${encodeURIComponent(headSha)}`,
      method: 'GET',
      token,
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_git_get_commit',
    });
    if (!commitRes.ok) {
      throw createWriteFailedError(`github_git_get_commit_http_${commitRes.status}`);
    }
    const baseTreeSha = commitRes.data.tree?.sha?.trim();
    if (!baseTreeSha) {
      throw createWriteFailedError('github_git_get_commit_missing_tree_sha');
    }

    // 3. POST blobs in parallel (JSON + every binary image); reuse immutable blob SHAs on retry
    if (!cachedTreeBlobs) {
      const blobRequests: Array<{ path: string; content: string }> = [
        { path: recipePath, content: recipeJsonBase64 },
        ...persistedImages.map((img) => ({
          path: img.repoPath,
          content: img.base64Content,
        })),
      ];

      cachedTreeBlobs = await Promise.all(
        blobRequests.map(async (item) => {
          const blobRes = await githubJsonRequest<{ sha?: string }>({
            url: `${repoApiBase}/git/blobs`,
            method: 'POST',
            token,
            body: {
              content: item.content,
              encoding: 'base64',
            },
            recipe,
            fetchImpl,
            timeoutMs,
            stepName: 'github_git_create_blob',
          });
          if (!blobRes.ok) {
            throw createWriteFailedError(`github_git_create_blob_http_${blobRes.status}`);
          }
          const blobSha = blobRes.data.sha?.trim();
          if (!blobSha) {
            throw createWriteFailedError('github_git_create_blob_missing_sha');
          }
          return { path: item.path, sha: blobSha };
        })
      );
    }

    // 4. POST new tree with base_tree
    const treeRes = await githubJsonRequest<{ sha?: string }>({
      url: `${repoApiBase}/git/trees`,
      method: 'POST',
      token,
      body: {
        base_tree: baseTreeSha,
        tree: cachedTreeBlobs.map((blob) => ({
          path: blob.path,
          mode: '100644',
          type: 'blob',
          sha: blob.sha,
        })),
      },
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_git_create_tree',
    });
    if (!treeRes.ok) {
      throw createWriteFailedError(`github_git_create_tree_http_${treeRes.status}`);
    }
    const newTreeSha = treeRes.data.sha?.trim();
    if (!newTreeSha) {
      throw createWriteFailedError('github_git_create_tree_missing_sha');
    }

    // 5. POST atomic commit
    const newCommitRes = await githubJsonRequest<{ sha?: string }>({
      url: `${repoApiBase}/git/commits`,
      method: 'POST',
      token,
      body: {
        message: commitMessage,
        tree: newTreeSha,
        parents: [headSha],
      },
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_git_create_commit',
    });
    if (!newCommitRes.ok) {
      throw createWriteFailedError(`github_git_create_commit_http_${newCommitRes.status}`);
    }
    const newCommitSha = newCommitRes.data.sha?.trim();
    if (!newCommitSha) {
      throw createWriteFailedError('github_git_create_commit_missing_sha');
    }

    // 6. PATCH branch ref (non-force); retry once on 409/422 non-fast-forward conflict
    const patchRes = await githubJsonRequest<{ object?: { sha?: string } }>({
      url: refsPatchUrl,
      method: 'PATCH',
      token,
      body: {
        sha: newCommitSha,
        force: false,
      },
      recipe,
      fetchImpl,
      timeoutMs,
      stepName: 'github_git_patch_ref',
      allowConflict: attempt === 0,
    });

    if (patchRes.ok) {
      return {
        commitSha: newCommitSha,
        recipePath,
        committedImagePaths: persistedImages.map((img) => img.repoPath),
      };
    }
  }

  throw createWriteFailedError('github_git_patch_ref_conflict');
}
