import type { CookbookRecipeDetail, CookbookRecipeSummary } from './parsely-client.js';
import { cloudRows, ingredientRows, instructionRows } from './recipe-format.js';
import type { NutritionInfo, Recipe, RecipeVideoMetadata } from './scraper.js';

/** A recipe in a list. */
export interface RecipeSummaryJson {
  recipeId: string | null;
  title: string;
  description: string | null;
  totalTimeMinutes: number | null;
  tags: string[];
  folderId: string | null;
  isFavorite: boolean | null;
  isPinned: boolean | null;
  selectedServings: number | null;
  imageUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * The one form in which every command prints a recipe, and which `--input` takes back.
 * What is not known is null.
 */
export interface RecipeJson extends RecipeSummaryJson {
  /** The amounts are for this many servings. `selectedServings` only scales them in the apps. */
  servings: number | null;
  prepTimeMinutes: number | null;
  cookTimeMinutes: number | null;
  ingredients: Array<{ text: string; section: string | null; checked: boolean | null }>;
  instructions: Array<{ text: string; section: string | null }>;
  notes: string | null;
  personalNotes: string | null;
  sourceUrl: string | null;
  yieldText: string | null;
  yieldQuantity: number | null;
  yieldUnit: string | null;
  difficulty: string | null;
  rating: number | null;
  reviewCount: number | null;
  nutrition: NutritionInfo | null;
  video: RecipeVideoMetadata | null;
  saved: boolean;
  isPrivate: boolean | null;
  truncated: boolean;
  revision: string | null;
  warnings: string[];
}

const isoTime = (milliseconds: number) => new Date(milliseconds).toISOString();

export function cookbookSummaryJson(summary: CookbookRecipeSummary): RecipeSummaryJson {
  return {
    recipeId: summary.recipeId,
    title: summary.title,
    description: summary.description || null,
    totalTimeMinutes: summary.totalTimeMinutes || null,
    tags: summary.tags,
    folderId: summary.folderId,
    isFavorite: summary.isFavorite,
    isPinned: summary.isPinned,
    selectedServings: summary.selectedServings,
    imageUrl: summary.imageUrl,
    createdAt: isoTime(summary.createdAt),
    updatedAt: isoTime(summary.updatedAt),
  };
}

/** A recipe from the cookbook. */
export function cookbookRecipeJson(
  detail: CookbookRecipeDetail,
  { isPrivate = null, warnings = [] }: { isPrivate?: boolean | null; warnings?: string[] } = {},
): RecipeJson {
  return {
    ...cookbookSummaryJson(detail),
    servings: detail.servings || null,
    prepTimeMinutes: detail.prepTimeMinutes || null,
    cookTimeMinutes: detail.cookTimeMinutes || null,
    ingredients: cloudRows(detail.ingredients).map(({ text, section, checked }) => ({
      text, section: section ?? null, checked: checked ?? false,
    })),
    instructions: cloudRows(detail.instructions).map(({ text, section }) => ({ text, section: section ?? null })),
    notes: detail.notes || null,
    personalNotes: detail.personalNotes || null,
    sourceUrl: detail.sourceUrl,
    yieldText: detail.yieldText ?? null,
    yieldQuantity: detail.yieldQuantity ?? null,
    yieldUnit: detail.yieldUnit ?? null,
    difficulty: detail.difficulty ?? null,
    rating: null,
    reviewCount: null,
    nutrition: detail.nutrition ?? null,
    video: detail.video ?? null,
    saved: true,
    isPrivate,
    truncated: detail.truncated,
    revision: detail.revision,
    warnings,
  };
}

/** A recipe that was just read from a link or a file. */
export function readRecipeJson(recipe: Recipe, warnings: string[] = []): RecipeJson {
  return {
    recipeId: recipe.recipeId ?? null,
    title: recipe.name ?? 'Untitled Recipe',
    description: recipe.description || null,
    totalTimeMinutes: recipe.totalTime || null,
    tags: recipe.tags ?? [],
    folderId: recipe.folderId ?? null,
    isFavorite: null,
    isPinned: null,
    selectedServings: null,
    imageUrl: recipe.imageUrl ?? null,
    createdAt: null,
    updatedAt: null,
    servings: recipe.servings || null,
    prepTimeMinutes: recipe.prepTime || null,
    cookTimeMinutes: recipe.cookTime || null,
    ingredients: ingredientRows(recipe).map(({ text, section }) => ({ text, section: section ?? null, checked: null })),
    instructions: instructionRows(recipe).map(({ text, section }) => ({ text, section: section ?? null })),
    notes: recipe.notes || null,
    personalNotes: null,
    sourceUrl: recipe.originalUrl ?? null,
    yieldText: recipe.yieldText ?? null,
    yieldQuantity: recipe.yieldQuantity ?? null,
    yieldUnit: recipe.yieldUnit ?? null,
    difficulty: null,
    rating: recipe.rating ?? null,
    reviewCount: recipe.reviewCount ?? null,
    nutrition: recipe.nutrition ?? null,
    video: recipe.video ?? null,
    saved: recipe.saved ?? false,
    isPrivate: recipe.saved ? recipe.isPrivate ?? null : null,
    truncated: false,
    revision: null,
    warnings,
  };
}
