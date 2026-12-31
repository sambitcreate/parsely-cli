import { ingredientRows, instructionRows, type RecipeRow } from './recipe-format.js';
import type { Recipe } from './scraper.js';

function minutes(value: number): string | undefined {
  return value > 0 ? `PT${value}M` : undefined;
}

/** Puts neighbouring rows of one section in a group. Rows outside a section stand alone. */
function grouped<T>(rows: RecipeRow[], toItem: (text: string) => T): object[] {
  const items: Array<T | { '@type': 'HowToSection'; name: string; itemListElement: T[] }> = [];
  let open: { name: string; itemListElement: T[] } | undefined;
  for (const { text, section } of rows) {
    // Parsely reads a line break as the start of another row.
    const item = toItem(text.replace(/\s+/g, ' ').trim());
    if (!section) {
      open = undefined;
      items.push(item);
    } else {
      if (open?.name !== section) {
        const group = { '@type': 'HowToSection' as const, name: section, itemListElement: [] as T[] };
        items.push(group);
        open = group;
      }
      open.itemListElement.push(item);
    }
  }
  return items as object[];
}

/**
 * A small web page with only this recipe, in the Schema.org form that Parsely reads word for word.
 * The same recipe must always give the same page: Parsely uses it to recognize a file saved before.
 */
export function recipePage(recipe: Recipe): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: recipe.name,
    description: recipe.description,
    url: recipe.originalUrl,
    image: recipe.imageUrl,
    prepTime: minutes(recipe.prepTime),
    cookTime: minutes(recipe.cookTime),
    totalTime: minutes(recipe.totalTime),
    // Parsely keeps the first wording it can count, so the words come before the bare number.
    recipeYield: [recipe.yieldText, recipe.servings > 0 ? String(recipe.servings) : undefined].filter(Boolean),
    keywords: recipe.tags,
    recipeIngredient: grouped(ingredientRows(recipe), (text) => text),
    recipeInstructions: grouped(instructionRows(recipe), (text) => ({ '@type': 'HowToStep', text })),
    nutrition: recipe.nutrition ? { '@type': 'NutritionInformation', ...recipe.nutrition } : undefined,
    aggregateRating: recipe.rating
      ? { '@type': 'AggregateRating', ratingValue: recipe.rating, ratingCount: recipe.reviewCount ?? undefined }
      : undefined,
    video: recipe.video ? { '@type': 'VideoObject', ...recipe.video } : undefined,
    recipeNotes: recipe.notes ?? undefined,
  };
  // Without "<", text from a page can neither close the script nor open a comment.
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><script type="application/ld+json">${json}</script></head><body></body></html>`;
}
