import type {
  IngredientGroup,
  IngredientItem,
  Recipe,
  RecipeDifficulty,
  RecipeImage,
  RecipeStep,
  RecipeVideo,
} from '../types/recipe.js';
import {
  CATEGORY_NAMES,
  DIFFICULTY_LEVELS,
  GITHUB_REPO,
  LIMITS,
} from './constants.js';
import { aiRecipeDraftSchema, type AiRecipeDraft } from './recipeSchema.js';
import { isSafeImageFilename, sanitizeSlug } from './security.js';
import { PipelineError, type VideoCandidate } from './types.js';

type CategoryName = (typeof CATEGORY_NAMES)[number];

export interface NormalizeRecipeContext {
  mode: 'url' | 'text';
  slug?: string;
  sourceUrl?: string;
  sourceDomain?: string;
  allowedImageUrls?: Iterable<string>;
  allowedVideoCandidates?: readonly VideoCandidate[];
  createdAt?: string;
  ensureFallbackImage?: boolean;
}

export interface NormalizedRecipeResult {
  recipe: Recipe;
  imageSearchQueries: string[];
}

const LOCAL_RECIPE_IMAGE_PREFIX = '/images/recipes/';
const FALLBACK_IMAGE_URL = '/favicon.svg';

const CATEGORY_ALIASES: Record<string, CategoryName> = {
  sniadania: 'Śniadania',
  sniadanie: 'Śniadania',
  breakfast: 'Śniadania',
  brunch: 'Śniadania',
  zupy: 'Zupy',
  zupa: 'Zupy',
  soup: 'Zupy',
  soups: 'Zupy',
  'dania glowne': 'Dania główne',
  'danie glowne': 'Dania główne',
  obiad: 'Dania główne',
  obiady: 'Dania główne',
  main: 'Dania główne',
  'main course': 'Dania główne',
  'main dish': 'Dania główne',
  dinner: 'Dania główne',
  lunch: 'Dania główne',
  'salatki i przekaski': 'Sałatki i przekąski',
  salatki: 'Sałatki i przekąski',
  salatka: 'Sałatki i przekąski',
  przekaski: 'Sałatki i przekąski',
  przekaska: 'Sałatki i przekąski',
  salad: 'Sałatki i przekąski',
  salads: 'Sałatki i przekąski',
  appetizer: 'Sałatki i przekąski',
  appetizers: 'Sałatki i przekąski',
  snack: 'Sałatki i przekąski',
  snacks: 'Sałatki i przekąski',
  'desery i wypieki': 'Desery i wypieki',
  desery: 'Desery i wypieki',
  deser: 'Desery i wypieki',
  wypieki: 'Desery i wypieki',
  ciasta: 'Desery i wypieki',
  ciasto: 'Desery i wypieki',
  dessert: 'Desery i wypieki',
  desserts: 'Desery i wypieki',
  baking: 'Desery i wypieki',
  cake: 'Desery i wypieki',
  sweet: 'Desery i wypieki',
  'napoje i dodatki': 'Napoje i dodatki',
  napoje: 'Napoje i dodatki',
  napoj: 'Napoje i dodatki',
  dodatki: 'Napoje i dodatki',
  sosy: 'Napoje i dodatki',
  sos: 'Napoje i dodatki',
  drink: 'Napoje i dodatki',
  drinks: 'Napoje i dodatki',
  beverage: 'Napoje i dodatki',
  beverages: 'Napoje i dodatki',
  side: 'Napoje i dodatki',
  'side dish': 'Napoje i dodatki',
  sauce: 'Napoje i dodatki',
};

const DIFFICULTY_ALIASES: Record<string, RecipeDifficulty> = {
  latwy: 'Łatwy',
  prosty: 'Łatwy',
  easy: 'Łatwy',
  simple: 'Łatwy',
  beginner: 'Łatwy',
  sredni: 'Średni',
  umiarkowany: 'Średni',
  medium: 'Średni',
  moderate: 'Średni',
  intermediate: 'Średni',
  wymagajacy: 'Wymagający',
  trudny: 'Wymagający',
  hard: 'Wymagający',
  difficult: 'Wymagający',
  advanced: 'Wymagający',
};

function normalizeLookupKey(raw: string): string {
  return slugifyPolish(raw).replace(/-/g, ' ').trim();
}

export function slugifyPolish(
  title: string,
  maxLength: number = LIMITS.maxSlugLength
): string {
  const slug = sanitizeSlug(title, maxLength);
  return slug || 'przepis';
}

export function generateUniqueSlug(
  baseTitleOrSlug: string,
  existingFilesOrSlugs: Iterable<string>
): string {
  const existing = new Set<string>();
  for (const entry of existingFilesOrSlugs) {
    const cleaned = entry
      .trim()
      .replace(/\.json$/i, '')
      .toLowerCase();
    if (cleaned) {
      existing.add(cleaned);
    }
  }

  const baseSlug = slugifyPolish(baseTitleOrSlug, LIMITS.maxSlugLength);
  if (!existing.has(baseSlug)) {
    return baseSlug;
  }

  for (let counter = 2; counter < 10_000; counter += 1) {
    const suffix = `-${counter}`;
    const maxBaseLen = Math.max(1, LIMITS.maxSlugLength - suffix.length);
    const trimmedBase = baseSlug.slice(0, maxBaseLen).replace(/-+$/g, '') || 'przepis';
    const candidate = sanitizeSlug(`${trimmedBase}${suffix}`, LIMITS.maxSlugLength);
    if (candidate && !existing.has(candidate)) {
      return candidate;
    }
  }

  throw new PipelineError({
    status: 500,
    code: 'UNKNOWN',
    message: 'Nie udało się wygenerować unikalnego identyfikatora przepisu.',
  });
}

function normalizeCategory(raw: string | undefined): CategoryName {
  if (!raw) {
    return 'Dania główne';
  }
  const trimmed = raw.trim();
  const exact = CATEGORY_NAMES.find((c) => c.toLowerCase() === trimmed.toLowerCase());
  if (exact) {
    return exact;
  }
  const key = normalizeLookupKey(trimmed);
  return CATEGORY_ALIASES[key] ?? 'Dania główne';
}

function normalizeDifficulty(raw: string | undefined): RecipeDifficulty {
  if (!raw) {
    return 'Średni';
  }
  const trimmed = raw.trim();
  const exact = DIFFICULTY_LEVELS.find((d) => d.toLowerCase() === trimmed.toLowerCase());
  if (exact) {
    return exact;
  }
  const key = normalizeLookupKey(trimmed);
  return DIFFICULTY_ALIASES[key] ?? 'Średni';
}

function deduplicateStrings(values: readonly string[] | undefined, maxItems = 20): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
    if (result.length >= maxItems) {
      break;
    }
  }
  return result;
}

function roundAmount(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function normalizeIngredientGroups(groups: AiRecipeDraft['ingredientGroups']): IngredientGroup[] {
  const normalizedGroups: IngredientGroup[] = [];

  for (const group of groups) {
    const items: IngredientItem[] = [];
    for (const item of group.items) {
      const name = item.name.trim();
      if (!name) {
        continue;
      }

      const normalizedItem: IngredientItem = {
        name,
        amount:
          typeof item.amount === 'number' && Number.isFinite(item.amount) && item.amount >= 0
            ? roundAmount(item.amount)
            : null,
      };

      if (item.unit?.trim()) {
        normalizedItem.unit = item.unit.trim();
      }
      if (item.notes?.trim()) {
        normalizedItem.notes = item.notes.trim();
      }

      items.push(normalizedItem);
    }

    if (items.length > 0) {
      const normalizedGroup: IngredientGroup = { items };
      if (group.groupName?.trim()) {
        normalizedGroup.groupName = group.groupName.trim();
      }
      normalizedGroups.push(normalizedGroup);
    }
  }

  return normalizedGroups;
}

function normalizeImages(
  draftImages: AiRecipeDraft['images'],
  allowedImageSet: Set<string>,
  title: string,
  ensureFallbackImage: boolean
): RecipeImage[] {
  const seen = new Set<string>();
  const grounded: RecipeImage[] = [];

  for (const img of draftImages) {
    const url = img.url.trim();
    if (!url || !allowedImageSet.has(url) || seen.has(url)) {
      continue;
    }
    seen.add(url);

    const entry: RecipeImage = {
      url,
      isMain: img.isMain === true,
    };
    if (img.caption?.trim()) {
      entry.caption = img.caption.trim();
    }
    grounded.push(entry);
  }

  if (grounded.length === 0 && ensureFallbackImage) {
    grounded.push({
      url: FALLBACK_IMAGE_URL,
      caption: title,
      isMain: true,
    });
  }

  if (grounded.length === 0) {
    return [];
  }

  const mainIndex = grounded.findIndex((img) => img.isMain === true);
  if (mainIndex > 0) {
    const [mainImage] = grounded.splice(mainIndex, 1);
    if (mainImage) {
      grounded.unshift(mainImage);
    }
  }

  return grounded.map((img, index) => ({
    ...img,
    isMain: index === 0,
  }));
}

function normalizeVideos(
  draftVideos: AiRecipeDraft['videos'],
  allowedVideoCandidates: readonly VideoCandidate[] | undefined
): RecipeVideo[] {
  if (!allowedVideoCandidates || allowedVideoCandidates.length === 0 || draftVideos.length === 0) {
    return [];
  }

  const byUrl = new Map<string, VideoCandidate>();
  const byEmbedUrl = new Map<string, VideoCandidate>();

  for (const candidate of allowedVideoCandidates) {
    byUrl.set(candidate.url.trim(), candidate);
    byEmbedUrl.set(candidate.embedUrl.trim(), candidate);
  }

  const seenEmbed = new Set<string>();
  const grounded: RecipeVideo[] = [];

  for (const video of draftVideos) {
    const matched =
      byUrl.get(video.url.trim()) ?? byEmbedUrl.get(video.embedUrl.trim()) ?? undefined;
    if (!matched) {
      continue;
    }
    if (seenEmbed.has(matched.embedUrl)) {
      continue;
    }
    seenEmbed.add(matched.embedUrl);

    const entry: RecipeVideo = {
      url: matched.url,
      platform: matched.platform,
      embedUrl: matched.embedUrl,
    };
    const title = video.title?.trim() || matched.title?.trim();
    if (title) {
      entry.title = title;
    }
    grounded.push(entry);
  }

  return grounded;
}

function normalizeSteps(
  draftSteps: AiRecipeDraft['steps'],
  allowedImageSet: Set<string>
): RecipeStep[] {
  const steps: RecipeStep[] = [];
  for (const step of draftSteps) {
    const instruction = step.instruction.trim();
    if (!instruction) {
      continue;
    }
    const normalizedStep: RecipeStep = {
      stepNumber: steps.length + 1,
      instruction,
    };
    if (step.title?.trim()) {
      normalizedStep.title = step.title.trim();
    }
    if (step.tip?.trim()) {
      normalizedStep.tip = step.tip.trim();
    }
    if (step.imageUrl?.trim() && allowedImageSet.has(step.imageUrl.trim())) {
      normalizedStep.imageUrl = step.imageUrl.trim();
    }
    steps.push(normalizedStep);
  }
  return steps;
}

function resolveSourceInfo(
  slug: string,
  context: NormalizeRecipeContext
): { sourceUrl: string; sourceDomain: string } {
  const rawSourceUrl = context.sourceUrl?.trim();
  if (rawSourceUrl) {
    try {
      const parsed = new URL(rawSourceUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const domain =
          context.sourceDomain?.trim() || parsed.hostname.replace(/^www\./i, '').toLowerCase();
        return {
          sourceUrl: parsed.toString(),
          sourceDomain: domain || 'własny przepis',
        };
      }
    } catch {
      // Fall through to default source URL
    }
  }

  return {
    sourceUrl: `${GITHUB_REPO.publicBaseUrl}/przepis/${slug}`,
    sourceDomain: 'własny przepis',
  };
}

export function normalizeRecipeDraft(
  rawDraft: unknown,
  context: NormalizeRecipeContext
): NormalizedRecipeResult {
  const parsed = aiRecipeDraftSchema.safeParse(rawDraft);
  if (!parsed.success) {
    throw new PipelineError({
      status: 502,
      code: 'AI_PROVIDER_FAILED',
      message: 'Model AI zwrócił niekompletny lub nieprawidłowy format przepisu.',
      retryable: true,
    });
  }

  const draft = parsed.data;
  const title = draft.title.trim();
  const summary = draft.summary.trim() || `Domowy przepis na ${title}.`;
  const slug = context.slug ? sanitizeSlug(context.slug) || slugifyPolish(title) : slugifyPolish(title);

  const allowedImageSet = new Set<string>();
  if (context.allowedImageUrls) {
    for (const url of context.allowedImageUrls) {
      const trimmed = url.trim();
      if (trimmed) {
        allowedImageSet.add(trimmed);
      }
    }
  }

  const ingredientGroups = normalizeIngredientGroups(draft.ingredientGroups);
  const steps = normalizeSteps(draft.steps, allowedImageSet);

  if (ingredientGroups.length === 0 || steps.length === 0) {
    throw new PipelineError({
      status: 502,
      code: 'AI_PROVIDER_FAILED',
      message: 'Model AI nie wygenerował wymaganych składników lub kroków przygotowania.',
      retryable: true,
    });
  }

  const prepTimeMinutes =
    typeof draft.prepTimeMinutes === 'number' && draft.prepTimeMinutes >= 0
      ? Math.round(draft.prepTimeMinutes)
      : undefined;
  const cookTimeMinutes =
    typeof draft.cookTimeMinutes === 'number' && draft.cookTimeMinutes >= 0
      ? Math.round(draft.cookTimeMinutes)
      : undefined;

  let totalTimeMinutes =
    typeof draft.totalTimeMinutes === 'number' && draft.totalTimeMinutes > 0
      ? Math.round(draft.totalTimeMinutes)
      : (prepTimeMinutes ?? 0) + (cookTimeMinutes ?? 0);

  if (totalTimeMinutes <= 0) {
    totalTimeMinutes = 30;
  }

  const servings =
    typeof draft.servings === 'number' && draft.servings > 0
      ? Math.round(draft.servings * 10) / 10
      : 4;

  const images = normalizeImages(
    draft.images,
    allowedImageSet,
    title,
    context.ensureFallbackImage === true
  );
  const videos = normalizeVideos(draft.videos, context.allowedVideoCandidates);
  const { sourceUrl, sourceDomain } = resolveSourceInfo(slug, context);

  const rawLang = draft.originalLanguage.trim().toLowerCase();
  const originalLanguage = rawLang.length >= 2 ? rawLang : 'pl';

  const createdAt =
    context.createdAt && !Number.isNaN(Date.parse(context.createdAt))
      ? context.createdAt
      : new Date().toISOString();

  const recipe: Recipe = {
    id: slug,
    slug,
    title,
    summary,
    category: normalizeCategory(draft.category),
    tags: deduplicateStrings(draft.tags, 12),
    ...(prepTimeMinutes !== undefined ? { prepTimeMinutes } : {}),
    ...(cookTimeMinutes !== undefined ? { cookTimeMinutes } : {}),
    totalTimeMinutes,
    servings,
    difficulty: normalizeDifficulty(draft.difficulty),
    images,
    videos,
    ingredientGroups,
    steps,
    chefTips: deduplicateStrings(draft.chefTips, 10),
    sourceUrl,
    sourceDomain,
    originalLanguage,
    createdAt,
  };

  return {
    recipe,
    imageSearchQueries: deduplicateStrings(draft.imageSearchQueries, 5),
  };
}

function rewriteSingleLocalImageUrl(
  url: string,
  commitSha: string,
  owner: string,
  repoName: string
): string {
  if (!url.startsWith(LOCAL_RECIPE_IMAGE_PREFIX)) {
    return url;
  }
  const filename = url.slice(LOCAL_RECIPE_IMAGE_PREFIX.length);
  if (!isSafeImageFilename(filename)) {
    return url;
  }
  return `https://raw.githubusercontent.com/${owner}/${repoName}/${commitSha}/public/images/recipes/${filename}`;
}

export function rewritePreviewRecipeImages(
  recipe: Recipe,
  commitSha: string,
  repo: { owner?: string; repo?: string } = {}
): Recipe {
  const cleanSha = commitSha.trim();
  if (!cleanSha || !/^[a-zA-Z0-9._-]+$/.test(cleanSha)) {
    return {
      ...recipe,
      images: recipe.images.map((img) => ({ ...img })),
      steps: recipe.steps.map((step) => ({ ...step })),
    };
  }

  const owner = repo.owner?.trim() || GITHUB_REPO.owner;
  const repoName = repo.repo?.trim() || GITHUB_REPO.repo;

  return {
    ...recipe,
    images: recipe.images.map((img) => ({
      ...img,
      url: rewriteSingleLocalImageUrl(img.url, cleanSha, owner, repoName),
    })),
    steps: recipe.steps.map((step) => ({
      ...step,
      ...(step.imageUrl
        ? {
            imageUrl: rewriteSingleLocalImageUrl(step.imageUrl, cleanSha, owner, repoName),
          }
        : {}),
    })),
  };
}
