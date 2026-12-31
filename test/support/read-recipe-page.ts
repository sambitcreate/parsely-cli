/** Reads a recipe the way Parsely's server does, written apart from the CLI so tests can compare the two. */

interface Row { text: string; section?: string }

export interface ReadRecipe {
  title: string;
  description: string | null;
  image: string | null;
  servings: number | null;
  prepTime: number;
  cookTime: number;
  totalTime: number;
  ingredients: Row[];
  instructions: Row[];
  tags: string[];
  yieldText: string | null;
  notes: string | null;
  rating: number | null;
  nutrition: object | null;
}

type Data = Record<string, unknown>;

function rows(items: unknown, section?: string): Row[] {
  return (Array.isArray(items) ? items : []).flatMap((item: string | Data) => {
    if (typeof item === 'string') return { text: item.trim(), section };
    if (Array.isArray(item.itemListElement)) return rows(item.itemListElement, item.name as string);
    // A line break in a step starts another step.
    return String(item.text).split('\n').map((text) => ({ text: text.trim(), section }));
  }).filter(({ text }) => text);
}

const minutes = (value: unknown) => Number(/^PT(\d+)M$/.exec(String(value))?.[1] ?? 0);

export function readRecipeData(data: Data): ReadRecipe | null {
  const yields = [data.recipeYield ?? []].flat().map(String);
  const recipe: ReadRecipe = {
    title: String(data.name ?? 'Untitled Recipe'),
    description: (data.description as string) ?? null,
    image: (data.image as string) ?? null,
    servings: yields.map((text) => Number.parseInt(text.replace(/^\D+/, ''), 10)).find((count) => count > 0) ?? null,
    prepTime: minutes(data.prepTime),
    cookTime: minutes(data.cookTime),
    totalTime: minutes(data.totalTime),
    ingredients: rows(data.recipeIngredient),
    instructions: rows(data.recipeInstructions),
    tags: (data.keywords as string[]) ?? [],
    yieldText: yields[0] ?? null,
    notes: (data.recipeNotes as string) ?? null,
    rating: ((data.aggregateRating as Data)?.ratingValue as number) ?? null,
    nutrition: (data.nutrition as object) ?? null,
  };
  const complete = recipe.title !== 'Untitled Recipe' && recipe.ingredients.length > 0 && recipe.instructions.length > 0;
  return complete ? recipe : null;
}

/** The end of the script is the first "</script", also when it was meant as text. */
export function readRecipePage(html: string): ReadRecipe | null {
  const json = /<script type="application\/ld\+json">([\s\S]*?)<\/script/i.exec(html)?.[1];
  try {
    return json ? readRecipeData(JSON.parse(json)) : null;
  } catch {
    return null;
  }
}

/** Notes such as "# Chili", "- Beans", "1. Simmer." */
export function readRecipeNotes(text: string): ReadRecipe | null {
  const lines = (pattern: RegExp) => [...text.matchAll(pattern)].map(([, line]) => line!);
  return readRecipeData({
    name: lines(/^# (.+)$/gm)[0],
    recipeIngredient: lines(/^- (.+)$/gm),
    recipeInstructions: lines(/^\d+\. (.+)$/gm),
  });
}
