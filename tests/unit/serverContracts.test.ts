import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CATEGORY_NAMES as FRONTEND_CATEGORIES } from '../../src/constants/categories';
import {
  DIFFICULTY_LEVELS as FRONTEND_DIFFICULTIES,
  recipeSchema,
  VIDEO_PLATFORMS as FRONTEND_VIDEO_PLATFORMS,
} from '../../src/schemas/recipe';
import {
  CATEGORY_NAMES as SERVER_CATEGORIES,
  DIFFICULTY_LEVELS as SERVER_DIFFICULTIES,
  VIDEO_PLATFORMS as SERVER_VIDEO_PLATFORMS,
} from '../../src/server/constants';
import {
  addRecipeRequestSchema,
  aiRecipeDraftSchema,
  serverRecipeSchema,
} from '../../src/server/recipeSchema';

const RECIPES_DIR = path.resolve(process.cwd(), 'src/content/recipes');

function createBaseRecipe() {
  return {
    id: 'zupa-pomidorowa',
    slug: 'zupa-pomidorowa',
    title: 'Domowa zupa pomidorowa',
    summary: 'Klasyczna zupa pomidorowa na bulionie warzywnym.',
    category: 'Zupy',
    tags: ['zupa', 'pomidory'],
    prepTimeMinutes: 10,
    cookTimeMinutes: 30,
    totalTimeMinutes: 40,
    servings: 4,
    difficulty: 'Łatwy',
    images: [{ url: 'https://example.com/zupa.jpg', caption: 'Zupa', isMain: true }],
    videos: [],
    ingredientGroups: [
      {
        groupName: 'Baza',
        items: [{ name: 'Passata pomidorowa', amount: 500, unit: 'ml' }],
      },
    ],
    steps: [{ stepNumber: 1, title: 'Gotowanie', instruction: 'Zagotuj bulion z passatą.' }],
    chefTips: ['Podaj z bazylią.'],
    sourceUrl: 'https://example.com/zupa-pomidorowa',
    sourceDomain: 'example.com',
    originalLanguage: 'pl',
    createdAt: '2026-11-12T18:00:00.000Z',
  };
}

describe('serverRecipeSchema parity with Astro src/schemas/recipe.ts', () => {
  it('keeps category, difficulty, and video platform enums 100% aligned', () => {
    expect(SERVER_CATEGORIES).toEqual(FRONTEND_CATEGORIES);
    expect(SERVER_DIFFICULTIES).toEqual(FRONTEND_DIFFICULTIES);
    expect(SERVER_VIDEO_PLATFORMS).toEqual(FRONTEND_VIDEO_PLATFORMS);
  });

  it('matches recipeSchema.safeParse across all committed src/content/recipes/*.json files', () => {
    const files = fs
      .readdirSync(RECIPES_DIR)
      .filter((name) => name.toLowerCase().endsWith('.json'));

    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(path.join(RECIPES_DIR, file), 'utf-8')) as unknown;
      const astroResult = recipeSchema.safeParse(raw);
      const serverResult = serverRecipeSchema.safeParse(raw);

      expect(serverResult.success, `Parity mismatch for ${file}`).toBe(astroResult.success);
      if (astroResult.success && serverResult.success) {
        expect(serverResult.data).toEqual(astroResult.data);
      }
    }
  });

  it('matches recipeSchema rejection behavior across invalid payloads', () => {
    const cases = [
      { ...createBaseRecipe(), category: 'Nieznana' },
      { ...createBaseRecipe(), difficulty: 'Niemożliwy' },
      { ...createBaseRecipe(), images: [] },
      { ...createBaseRecipe(), sourceUrl: 'not-a-url' },
      { ...createBaseRecipe(), createdAt: 'invalid-date' },
      { ...createBaseRecipe(), totalTimeMinutes: 0 },
      { ...createBaseRecipe(), servings: 0 },
      { ...createBaseRecipe(), ingredientGroups: [] },
      { ...createBaseRecipe(), steps: [] },
      {
        ...createBaseRecipe(),
        videos: [
          {
            url: 'https://vimeo.com/123',
            platform: 'vimeo',
            embedUrl: 'https://player.vimeo.com/video/123',
          },
        ],
      },
    ];

    for (const payload of cases) {
      expect(recipeSchema.safeParse(payload).success).toBe(false);
      expect(serverRecipeSchema.safeParse(payload).success).toBe(false);
    }
  });

  it('validates addRecipeRequestSchema discriminated union for url and text modes', () => {
    expect(
      addRecipeRequestSchema.safeParse({ mode: 'url', url: 'https://example.com/recipe' }).success
    ).toBe(true);
    expect(
      addRecipeRequestSchema.safeParse({
        mode: 'text',
        recipeText: 'Składniki: 500 g mąki, 2 jajka, 250 ml mleka. Wymieszać i usmażyć naleśniki.',
        sourceUrl: 'https://example.com/nalesniki',
      }).success
    ).toBe(true);
    expect(addRecipeRequestSchema.safeParse({ mode: 'invalid' }).success).toBe(false);
    expect(addRecipeRequestSchema.safeParse({ mode: 'url' }).success).toBe(false);
  });

  it('accepts AI draft with empty images and imageSearchQueries plus string-coerced numbers', () => {
    const parsed = aiRecipeDraftSchema.safeParse({
      title: 'Placki ziemniaczane',
      summary: 'Chrupiące placki ziemniaczane.',
      category: 'Dania główne',
      tags: ['placki', 'obiad'],
      prepTimeMinutes: '15',
      cookTimeMinutes: '20',
      totalTimeMinutes: '35',
      servings: '4',
      difficulty: 'Łatwy',
      images: [],
      imageSearchQueries: ['Placki ziemniaczane', 'Potato pancakes'],
      videos: [],
      ingredientGroups: [
        {
          groupName: null,
          items: [
            { name: 'Ziemniaki', amount: '1000', unit: 'g', notes: null },
            { name: 'Sól', amount: null, unit: 'do smaku' },
          ],
        },
      ],
      steps: [
        {
          stepNumber: '1',
          title: 'Tarcie',
          instruction: 'Zetrzyj ziemniaki na tarce.',
          tip: null,
          imageUrl: null,
        },
      ],
      chefTips: [],
      originalLanguage: 'pl',
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.images).toEqual([]);
      expect(parsed.data.imageSearchQueries).toEqual(['Placki ziemniaczane', 'Potato pancakes']);
      expect(parsed.data.servings).toBe(4);
      expect(parsed.data.ingredientGroups[0]?.items[0]?.amount).toBe(1000);
      expect(parsed.data.ingredientGroups[0]?.items[1]?.amount).toBeNull();
    }
  });

  it('uses explicit .js extensions on all relative imports in api/ and src/server/ for Vercel Node ESM', () => {
    const dirs = [
      path.resolve(process.cwd(), 'api'),
      path.resolve(process.cwd(), 'src/server'),
    ];
    const missingExt: string[] = [];

    for (const dir of dirs) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.ts')) continue;
        const fullPath = path.join(dir, entry);
        const content = fs.readFileSync(fullPath, 'utf8');
        const matches = content.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g);
        for (const m of matches) {
          const spec = m[1];
          if (!/\.(js|mjs|cjs|json)$/.test(spec)) {
            missingExt.push(`${path.relative(process.cwd(), fullPath)} -> ${spec}`);
          }
        }
      }
    }

    expect(missingExt).toEqual([]);
  });
});
