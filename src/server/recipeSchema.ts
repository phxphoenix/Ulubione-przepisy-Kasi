import { z } from 'zod';
import { CATEGORY_NAMES, DIFFICULTY_LEVELS, VIDEO_PLATFORMS } from './constants.js';

export const serverRecipeImageSchema = z.object({
  url: z.string().min(1),
  caption: z.string().optional(),
  isMain: z.boolean().optional(),
});

export const serverRecipeVideoSchema = z.object({
  url: z.string().min(1),
  platform: z.enum(VIDEO_PLATFORMS),
  embedUrl: z.string().min(1),
  title: z.string().optional(),
});

export const serverIngredientItemSchema = z.object({
  name: z.string().min(1),
  amount: z.number().nonnegative().nullable().optional(),
  unit: z.string().optional(),
  notes: z.string().optional(),
});

export const serverIngredientGroupSchema = z.object({
  groupName: z.string().optional(),
  items: z.array(serverIngredientItemSchema).min(1),
});

export const serverRecipeStepSchema = z.object({
  stepNumber: z.number().int().positive(),
  title: z.string().optional(),
  instruction: z.string().min(1),
  tip: z.string().optional(),
  imageUrl: z.string().min(1).optional(),
});

export const serverRecipeSchema = z.object({
  id: z.string().min(1).optional(),
  slug: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  category: z.enum(CATEGORY_NAMES),
  tags: z.array(z.string().min(1)).default([]),
  prepTimeMinutes: z.number().int().nonnegative().optional(),
  cookTimeMinutes: z.number().int().nonnegative().optional(),
  totalTimeMinutes: z.number().int().positive(),
  servings: z.number().positive(),
  difficulty: z.enum(DIFFICULTY_LEVELS),
  images: z
    .array(serverRecipeImageSchema)
    .min(1, 'Przepis wymaga co najmniej jednego zdjęcia'),
  videos: z.array(serverRecipeVideoSchema).default([]),
  ingredientGroups: z.array(serverIngredientGroupSchema).min(1),
  steps: z.array(serverRecipeStepSchema).min(1),
  chefTips: z.array(z.string().min(1)).default([]),
  sourceUrl: z.string().url(),
  sourceDomain: z.string().min(1),
  originalLanguage: z.string().min(2),
  createdAt: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
    message: 'Data utworzenia (createdAt) musi być poprawnym ciągiem ISO',
  }),
});

export type ServerRecipe = z.infer<typeof serverRecipeSchema>;

function coerceNullableNumber(value: unknown): unknown {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().replace(',', '.');
    if (!normalized) {
      return null;
    }
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : value;
  }
  return value;
}

function coerceOptionalNumber(value: unknown): unknown {
  const coerced = coerceNullableNumber(value);
  return coerced === null ? undefined : coerced;
}

function coerceOptionalString(value: unknown): unknown {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return value;
}

const nullableNumberSchema = z.preprocess(
  coerceNullableNumber,
  z.number().nonnegative().nullable().optional()
);

const optionalNonNegativeIntSchema = z.preprocess(
  coerceOptionalNumber,
  z.number().nonnegative().transform((v) => Math.round(v)).optional()
);

const optionalPositiveNumberSchema = z.preprocess(
  coerceOptionalNumber,
  z.number().positive().optional()
);

const optionalCleanStringSchema = z.preprocess(
  coerceOptionalString,
  z.string().min(1).optional()
);

export const aiRecipeDraftSchema = z.object({
  title: z.string().min(1),
  summary: z.string().min(1).optional().default(''),
  category: z.string().min(1).optional().default('Dania główne'),
  tags: z.array(z.string()).optional().default([]),
  prepTimeMinutes: optionalNonNegativeIntSchema,
  cookTimeMinutes: optionalNonNegativeIntSchema,
  totalTimeMinutes: optionalNonNegativeIntSchema,
  servings: optionalPositiveNumberSchema,
  difficulty: z.string().min(1).optional().default('Średni'),
  images: z
    .array(
      z.object({
        url: z.string().min(1),
        caption: optionalCleanStringSchema,
        isMain: z.boolean().optional(),
      })
    )
    .optional()
    .default([]),
  imageSearchQueries: z.array(z.string()).optional().default([]),
  videos: z
    .array(
      z.object({
        url: z.string().min(1),
        platform: z.string().min(1),
        embedUrl: z.string().min(1),
        title: optionalCleanStringSchema,
      })
    )
    .optional()
    .default([]),
  ingredientGroups: z
    .array(
      z.object({
        groupName: optionalCleanStringSchema,
        items: z
          .array(
            z.object({
              name: z.string().min(1),
              amount: nullableNumberSchema,
              unit: optionalCleanStringSchema,
              notes: optionalCleanStringSchema,
            })
          )
          .min(1),
      })
    )
    .min(1),
  steps: z
    .array(
      z.object({
        stepNumber: z.preprocess(
          coerceOptionalNumber,
          z.number().int().positive().optional()
        ),
        title: optionalCleanStringSchema,
        instruction: z.string().min(1),
        tip: optionalCleanStringSchema,
        imageUrl: optionalCleanStringSchema,
      })
    )
    .min(1),
  chefTips: z.array(z.string()).optional().default([]),
  originalLanguage: z.string().min(2).optional().default('pl'),
});

export type AiRecipeDraft = z.infer<typeof aiRecipeDraftSchema>;

export const addRecipeRequestSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('url'),
      url: z.string(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('text'),
      recipeText: z.string(),
      sourceUrl: z.string().optional(),
    })
    .strict(),
]);

export type ParsedAddRecipeRequest = z.infer<typeof addRecipeRequestSchema>;
