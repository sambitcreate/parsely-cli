const NUMBER = String.raw`(?<![\d.])\d{1,5}(?:\.\d{1,3})?(?:\s?[¼½¾⅓⅔⅛]|\s\d/\d)?`;
const SIZE_UNIT = String.raw`(?:\s?["″”]|-?in\b|[\s-]?(?:inch(?:es)?|cm|mm|px|pixels?|kg|g|grams?|ml|oz|ounces?|lbs?|pounds?)\b)`;
export const DIMENSIONS = new RegExp(`${NUMBER}${SIZE_UNIT}?-?(?:\\s?(?:[x×]|by)\\s?${NUMBER}${SIZE_UNIT}?)+`, 'giu');
const SIZES = new RegExp(
  `${DIMENSIONS.source}|${NUMBER}(?:-?\\s?(?:[-–]|to|or)\\s?${NUMBER})?${SIZE_UNIT}`,
  'giu',
);

const FRACTIONS: Record<string, number> = {
  '½': 1 / 2, '1/2': 1 / 2, '⅓': 1 / 3, '1/3': 1 / 3, '⅔': 2 / 3, '2/3': 2 / 3, '¼': 1 / 4, '1/4': 1 / 4, '¾': 3 / 4, '3/4': 3 / 4,
};
const FRACTION = String.raw`[½⅓⅔¼¾]|[123]/[234](?!\d)`;
const COUNT = new RegExp(
  String.raw`(?<![\d.-])(?:(?<only>${FRACTION})|(?<whole>\d+(?:\.\d+)?)(?:\s?(?<part>${FRACTION}))?)`
  + String.raw`(?<dozen>(?:\s?(?:[-–]|to|or)\s?\d+)?\s?dozen\b)?`,
  'iu',
);

/** "1 loaf, 10 servings" and "2 loaves (serves 12)" are for 10 and 12. */
const PEOPLE = new RegExp(
  String.raw`(?:${COUNT.source.replace(/\?<(?:only|whole|part|dozen)>/g, '?:')})(?:\s?(?:[-–/]|to|or)\s?\d+)?\s?(?:servings?\b|people\b|persons?\b|portions?\b)`
  + String.raw`|\b(?:serves|servings?:|for)\s\d.*`,
  'iu',
);

/** How many a text such as "Serves 4" or "2 dozen rolls" says. 0 when it does not say. */
export function countServings(text: string): number {
  // "one 9-inch tart" and "1200 x 800" are sizes, not counts.
  const counted = text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').replace(SIZES, ' ');
  const { whole, part, only, dozen } = (counted.match(PEOPLE)?.[0] ?? counted).match(COUNT)?.groups ?? {};
  const count = Number(whole ?? 0) + (FRACTIONS[part ?? only ?? ''] ?? 0);
  return Number.isFinite(count) ? count * (dozen ? 12 : 1) : 0;
}
