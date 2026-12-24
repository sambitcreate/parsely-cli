import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Recipe, NutritionInfo } from './scraper.js';
import type {
  CookbookRecipeDetail,
  CookbookRecipeSummary,
  EphemeralRecipePayload,
} from './parsely-client.js';
import { formatMinutes } from '../utils/helpers.js';

/** Older catalog rows can hold plain strings or omit a list entirely. */
function textItems(items: ReadonlyArray<{ text: string } | string> | null | undefined): string[] {
  return (items ?? [])
    .map((item) => (typeof item === 'string' ? item : item.text))
    .filter((text) => typeof text === 'string' && text.trim() !== '');
}

export function fromEphemeralRecipe(
  payload: EphemeralRecipePayload,
  meta: {
    saved?: boolean;
    recipeId?: string;
    folderId?: string | null;
    isPrivate?: boolean;
  } = {},
): Recipe {
  return {
    // Once saved, the cookbook ID is the one `get`, `edit`, and `move` accept.
    id: (meta.saved && meta.recipeId) || payload.id,
    name: payload.title,
    description: payload.description ?? undefined,
    prepTime: payload.prepTime ?? 0,
    cookTime: payload.cookTime ?? 0,
    totalTime: payload.totalTime ?? 0,
    servings: payload.servings ?? 0,
    recipeIngredient: textItems(payload.ingredients),
    recipeInstructions: textItems(payload.instructions),
    originalUrl: payload.originalUrl ?? undefined,
    imageUrl: payload.imageUrl ?? undefined,
    nutrition: (payload.nutrition ?? null) as NutritionInfo | null,
    tags: payload.tags ?? undefined,
    rating: payload.rating ?? undefined,
    reviewCount: payload.reviewCount ?? undefined,
    yieldText: payload.yieldText ?? undefined,
    yieldQuantity: payload.yieldQuantity ?? undefined,
    yieldUnit: payload.yieldUnit ?? undefined,
    ingredientSections: payload.ingredientSections,
    instructionSections: payload.instructionSections,
    video: payload.video ?? undefined,
    createdAt: payload.createdAt,
    recipeId: meta.recipeId,
    saved: meta.saved,
    folderId: meta.folderId ?? undefined,
    isPrivate: meta.isPrivate,
    source: 'cloud',
  };
}

export function fromMcpRecipeDetail(detail: CookbookRecipeDetail): Recipe {
  return {
    id: detail.recipeId,
    recipeId: detail.recipeId,
    name: detail.title,
    description: detail.description ?? undefined,
    prepTime: detail.prepTimeMinutes ?? 0,
    cookTime: detail.cookTimeMinutes ?? 0,
    totalTime: detail.totalTimeMinutes ?? 0,
    // Ingredient amounts are for `servings`; `selectedServings` only scales them in the app.
    servings: detail.servings ?? 0,
    recipeIngredient: detail.ingredients.map((item) => item.text),
    recipeInstructions: detail.instructions.map((step) => step.text),
    originalUrl: detail.sourceUrl ?? undefined,
    imageUrl: detail.imageUrl ?? undefined,
    nutrition: (detail.nutrition ?? null) as NutritionInfo | null,
    tags: detail.tags,
    yieldText: detail.yieldText ?? undefined,
    yieldQuantity: detail.yieldQuantity ?? undefined,
    yieldUnit: detail.yieldUnit ?? undefined,
    ingredientSections: detail.ingredientSections,
    instructionSections: detail.instructionSections,
    video: detail.video ?? undefined,
    notes: detail.notes ?? undefined,
    personalNotes: detail.personalNotes ?? undefined,
    revision: detail.revision,
    truncated: detail.truncated,
    createdAt: new Date(detail.createdAt).toISOString(),
    saved: true,
    folderId: detail.folderId ?? undefined,
    source: 'cookbook',
  };
}

export function extractInstructionStrings(recipe: Recipe): string[] {
  const raw = recipe.recipeInstructions;
  if (!raw) return [];
  const steps: string[] = [];
  for (const step of raw) {
    if (typeof step === 'string') {
      steps.push(step);
    } else if (step && typeof step === 'object') {
      if (step.text) steps.push(step.text);
      if (Array.isArray(step.itemListElement)) {
        for (const sub of step.itemListElement) {
          if (sub.text) steps.push(sub.text);
        }
      }
    }
  }
  return steps;
}

export function formatRecipeJson(recipe: Recipe): string {
  const instructions = extractInstructionStrings(recipe);
  const ingredients = recipe.recipeIngredient ?? [];

  const canonical = {
    id: recipe.id ?? recipe.recipeId ?? null,
    recipeId: recipe.recipeId ?? null,
    title: recipe.name ?? 'Untitled Recipe',
    description: recipe.description ?? null,
    prepTime: recipe.prepTime,
    cookTime: recipe.cookTime,
    totalTime: recipe.totalTime,
    servings: recipe.servings || null,
    ingredients: ingredients.map((text, index) => ({
      id: `ing-${index + 1}`,
      text,
      checked: false,
    })),
    instructions: instructions.map((text, index) => ({
      id: `step-${index + 1}`,
      step: index + 1,
      text,
    })),
    originalUrl: recipe.originalUrl ?? null,
    imageUrl: recipe.imageUrl ?? null,
    nutrition: recipe.nutrition ?? null,
    tags: recipe.tags ?? null,
    rating: recipe.rating ?? null,
    reviewCount: recipe.reviewCount ?? null,
    yieldText: recipe.yieldText ?? null,
    yieldQuantity: recipe.yieldQuantity ?? null,
    yieldUnit: recipe.yieldUnit ?? null,
    ingredientSections: recipe.ingredientSections ?? [],
    instructionSections: recipe.instructionSections ?? [],
    video: recipe.video ?? null,
    createdAt: recipe.createdAt ?? new Date().toISOString(),
    saved: recipe.saved ?? false,
    // The cookbook does not say whether a saved recipe is private.
    isPrivate: recipe.isPrivate ?? (recipe.source === 'cookbook' ? null : false),
    folderId: recipe.folderId ?? null,
    notes: recipe.notes ?? null,
    personalNotes: recipe.personalNotes ?? null,
    revision: recipe.revision ?? null,
    truncated: recipe.truncated ?? false,
    source: recipe.source,
  };

  return `${JSON.stringify(canonical, null, 2)}\n`;
}

export function formatRecipeMarkdown(recipe: Recipe): string {
  const lines: string[] = [];
  const title = recipe.name?.trim() || 'Untitled Recipe';
  lines.push(`# ${title}`);
  lines.push('');

  if (recipe.description?.trim()) {
    lines.push(recipe.description.trim());
    lines.push('');
  }

  const meta: string[] = [];
  if (recipe.prepTime > 0) meta.push(`- **Prep:** ${formatMinutes(recipe.prepTime)}`);
  if (recipe.cookTime > 0) meta.push(`- **Cook:** ${formatMinutes(recipe.cookTime)}`);
  if (recipe.totalTime > 0) meta.push(`- **Total:** ${formatMinutes(recipe.totalTime)}`);
  if (recipe.yieldText) {
    meta.push(`- **Yield:** ${recipe.yieldText}`);
  } else if (recipe.servings != null && recipe.servings > 0) {
    meta.push(`- **Servings:** ${recipe.servings}`);
  }
  if (recipe.tags && recipe.tags.length > 0) {
    meta.push(`- **Tags:** ${recipe.tags.join(', ')}`);
  }
  if (recipe.originalUrl) {
    meta.push(`- **Source:** ${recipe.originalUrl}`);
  }
  if (meta.length > 0) {
    lines.push(...meta, '');
  }

  const ingredients = recipe.recipeIngredient ?? [];
  lines.push('## Ingredients', '');
  if (ingredients.length > 0) {
    for (const item of ingredients) {
      lines.push(`- [ ] ${item}`);
    }
  } else {
    lines.push('_No ingredients listed._');
  }
  lines.push('');

  const instructions = extractInstructionStrings(recipe);
  lines.push('## Instructions', '');
  if (instructions.length > 0) {
    instructions.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  } else {
    lines.push('_No instructions listed._');
  }

  for (const [heading, text] of [['Notes', recipe.notes], ['My notes', recipe.personalNotes]]) {
    if (text?.trim()) lines.push('', `## ${heading}`, '', text.trim());
  }

  if (recipe.nutrition) {
    const nutritionLines: string[] = [];
    if (recipe.nutrition.calories) nutritionLines.push(`- Calories: ${recipe.nutrition.calories}`);
    if (recipe.nutrition.proteinContent) nutritionLines.push(`- Protein: ${recipe.nutrition.proteinContent}`);
    if (recipe.nutrition.carbohydrateContent) nutritionLines.push(`- Carbs: ${recipe.nutrition.carbohydrateContent}`);
    if (recipe.nutrition.fatContent) nutritionLines.push(`- Fat: ${recipe.nutrition.fatContent}`);
    if (recipe.nutrition.fiberContent) nutritionLines.push(`- Fiber: ${recipe.nutrition.fiberContent}`);
    if (recipe.nutrition.sugarContent) nutritionLines.push(`- Sugar: ${recipe.nutrition.sugarContent}`);
    if (recipe.nutrition.sodiumContent) nutritionLines.push(`- Sodium: ${recipe.nutrition.sodiumContent}`);
    if (nutritionLines.length > 0) {
      lines.push('', '## Nutrition', '', ...nutritionLines);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function formatRecipeListMarkdown(recipes: CookbookRecipeSummary[]): string {
  if (recipes.length === 0) return 'No recipes found.\n';
  return `${recipes.map((recipe) => {
    const time = recipe.totalTimeMinutes ? ` (${formatMinutes(recipe.totalTimeMinutes)})` : '';
    const flags = [recipe.isPinned ? 'pinned' : '', recipe.isFavorite ? 'favorite' : ''].filter(Boolean);
    const suffix = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
    return `- **${recipe.title.replace(/\s+/g, ' ')}**${time}${suffix} — \`${recipe.recipeId}\``;
  }).join('\n')}\n`;
}

export function slugifyRecipeTitle(title?: string): string {
  const slug = (title ?? 'recipe')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'recipe';
}

export function exportRecipeMarkdown(recipe: Recipe, outputPath?: string): string {
  const content = formatRecipeMarkdown(recipe);
  if (outputPath) {
    const target = resolve(outputPath);
    writeFileSync(target, content, 'utf8');
    return target;
  }

  // The file name comes from the page title, so never replace an existing file.
  const slug = slugifyRecipeTitle(recipe.name);
  for (let attempt = 1; ; attempt += 1) {
    const target = resolve(attempt === 1 ? `${slug}.md` : `${slug}-${attempt}.md`);
    try {
      writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' });
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 100) throw error;
    }
  }
}

export function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const candidates: Array<{ cmd: string; args: string[] }> = platform === 'darwin'
    ? [{ cmd: 'pbcopy', args: [] }]
    : platform === 'win32'
      ? [{ cmd: 'clip', args: [] }]
      : [
          { cmd: 'wl-copy', args: [] },
          { cmd: 'xclip', args: ['-selection', 'clipboard'] },
          { cmd: 'xsel', args: ['--clipboard', '--input'] },
        ];

  for (const candidate of candidates) {
    try {
      execFileSync(candidate.cmd, candidate.args, {
        input: text,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 2_000,
      });
      return;
    } catch {
      // Try next clipboard command.
    }
  }

  throw new Error('No system clipboard utility available (pbcopy, wl-copy, xclip, xsel, or clip).');
}
