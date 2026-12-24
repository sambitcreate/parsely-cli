import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseServings, type Recipe, type NutritionInfo } from './scraper.js';
import type {
  CookbookRecipeDetail,
  CookbookRecipeSummary,
  EphemeralRecipePayload,
} from './parsely-client.js';
import { formatMinutes } from '../utils/helpers.js';

type CloudRow = { text: string; section?: string } | string;

/** Older catalog rows can hold plain strings or omit a list entirely. */
function cloudRows(items: ReadonlyArray<CloudRow> | null | undefined): Array<{ text: string; section?: string }> {
  return (items ?? [])
    .map((item) => (typeof item === 'string' ? { text: item } : item))
    .filter((item) => typeof item.text === 'string' && item.text.trim() !== '')
    .map(({ text, section }) => ({ text, section: section?.trim() || undefined }));
}

function cloudLists(
  ingredients: ReadonlyArray<CloudRow> | null | undefined,
  instructions: ReadonlyArray<CloudRow> | null | undefined,
): Pick<Recipe, 'recipeIngredient' | 'ingredientRowSections' | 'recipeInstructions'> {
  const rows = cloudRows(ingredients);
  return {
    recipeIngredient: rows.map((row) => row.text),
    ingredientRowSections: rows.map((row) => row.section),
    recipeInstructions: cloudRows(instructions).map((row) => (row.section ? row : row.text)),
  };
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
    ...cloudLists(payload.ingredients, payload.instructions),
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
    ...cloudLists(detail.ingredients, detail.instructions),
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

export interface RecipeRow {
  text: string;
  section?: string;
  /** Set on the first row of each section. */
  heading?: string;
}

function withHeadings(rows: Array<{ text: string; section?: string }>): RecipeRow[] {
  let current: string | undefined;
  return rows.map(({ text, section }) => {
    // Rows after a section that are not part of it need a heading of their own.
    const heading = section === current ? undefined : section ?? 'Other';
    current = section;
    return { text, section, heading };
  });
}

export function ingredientRows(recipe: Recipe): RecipeRow[] {
  return withHeadings((recipe.recipeIngredient ?? []).map((text, index) => ({
    text,
    section: recipe.ingredientRowSections?.[index],
  })));
}

export function instructionRows(recipe: Recipe): RecipeRow[] {
  const steps: Array<{ text: string; section?: string }> = [];
  for (const step of recipe.recipeInstructions ?? []) {
    if (typeof step === 'string') {
      steps.push({ text: step });
      continue;
    }
    for (const text of [step.text, ...(step.itemListElement ?? []).map((item) => item.text)]) {
      if (text) steps.push({ text, section: step.section });
    }
  }
  return withHeadings(steps);
}

/** Servings and yield. Servings are left out when the yield in words already says them. */
export function yieldRows(recipe: Recipe): Array<{ label: 'Servings' | 'Yield'; value: string }> {
  const { servings, yieldText } = recipe;
  return [
    ...(servings > 0 && !(yieldText && parseServings(yieldText) === servings)
      ? [{ label: 'Servings' as const, value: String(servings) }]
      : []),
    ...(yieldText ? [{ label: 'Yield' as const, value: yieldText }] : []),
  ];
}

/** Where to watch the recipe video, preferring the video itself over a player. */
export function recipeVideoUrl(recipe: Recipe): string | undefined {
  return recipe.video?.contentUrl || recipe.video?.url || recipe.video?.embedUrl || undefined;
}

export function formatRecipeJson(recipe: Recipe): string {
  const canonical = {
    id: recipe.id ?? recipe.recipeId ?? null,
    recipeId: recipe.recipeId ?? null,
    title: recipe.name ?? 'Untitled Recipe',
    description: recipe.description ?? null,
    prepTime: recipe.prepTime,
    cookTime: recipe.cookTime,
    totalTime: recipe.totalTime,
    servings: recipe.servings || null,
    ingredients: ingredientRows(recipe).map(({ text, section }, index) => ({
      id: `ing-${index + 1}`,
      text,
      checked: false,
      section: section ?? null,
    })),
    instructions: instructionRows(recipe).map(({ text, section }, index) => ({
      id: `step-${index + 1}`,
      step: index + 1,
      text,
      section: section ?? null,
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
  for (const { label, value } of yieldRows(recipe)) meta.push(`- **${label}:** ${value}`);
  if (recipe.tags && recipe.tags.length > 0) {
    meta.push(`- **Tags:** ${recipe.tags.join(', ')}`);
  }
  if (recipe.originalUrl) {
    meta.push(`- **Source:** ${recipe.originalUrl}`);
  }
  const videoUrl = recipeVideoUrl(recipe);
  if (videoUrl) meta.push(`- **Video:** ${videoUrl}`);
  if (meta.length > 0) {
    lines.push(...meta, '');
  }

  const pushRows = (rows: RecipeRow[], marker: (index: number) => string) => {
    rows.forEach(({ text, heading }, index) => {
      if (heading) lines.push(...(index > 0 ? [''] : []), `### ${heading.replace(/\s+/g, ' ')}`, '');
      lines.push(`${marker(index)} ${text}`);
    });
  };

  const ingredients = ingredientRows(recipe);
  lines.push('## Ingredients', '');
  if (ingredients.length > 0) {
    pushRows(ingredients, () => '- [ ]');
  } else {
    lines.push('_No ingredients listed._');
  }
  lines.push('');

  const instructions = instructionRows(recipe);
  lines.push('## Instructions', '');
  if (instructions.length > 0) {
    pushRows(instructions, (index) => `${index + 1}.`);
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
