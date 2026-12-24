import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import BigText from 'ink-big-text';
import { theme } from '../theme.js';
import { buildOccurrenceKeys, formatMinutes, getUrlHost } from '../utils/helpers.js';
import { wrapText } from '../utils/text-layout.js';
import { ingredientRows, instructionRows, recipeVideoUrl, yieldRows, type RecipeRow } from '../services/recipe-format.js';
import type { Recipe } from '../services/scraper.js';

export interface RecipeActionNotice {
  tone: 'info' | 'success' | 'error';
  message: string;
}

interface RecipeCardProps {
  recipe: Recipe;
  width: number;
  height: number;
  sourceUrl?: string;
  actionNotice?: RecipeActionNotice | null;
}

const MIN_COMPACT_BODY_HEIGHT = 4;
const SECTION_MARKER = `${theme.symbols.arrow} `;

function formatTimeValue(minutes: number): string {
  if (minutes <= 0) return 'Not listed';
  return formatMinutes(minutes);
}

function buildRule(width: number, maxWidth: number): string {
  const length = Math.max(18, Math.min(width, maxWidth));
  return theme.symbols.line.repeat(length);
}

export function splitTitle(title: string, maxChars: number, maxLines = 3): string[] {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return ['Untitled recipe'];
  }

  const lines: string[] = wrapText(words.join(' '), maxChars);
  if (lines.length <= maxLines) {
    return lines;
  }

  const visible = lines.slice(0, maxLines);
  const lastIndex = visible.length - 1;
  const ellipsis = theme.symbols.ellipsis;
  const lastLine = visible[lastIndex] ?? '';
  visible[lastIndex] = lastLine.length >= maxChars
    ? `${lastLine.slice(0, Math.max(1, maxChars - ellipsis.length))}${ellipsis}`
    : `${lastLine}${ellipsis}`;

  return visible;
}

function estimateWrappedLines(items: string[], width: number, initialIndent = '', continuationIndent = initialIndent): number {
  return items.reduce(
    (total, item) => total + wrapText(item, width, initialIndent, continuationIndent).length + 1,
    0,
  );
}

function countHeadingLines(rows: RecipeRow[], width: number): number {
  return rows.reduce((total, row) => total + (row.heading ? wrapText(row.heading, width).length : 0), 0);
}

export function shouldUseCompactRecipeLayout({
  width,
  height,
  recipe,
  ingredients,
  instructions,
}: {
  width: number;
  height: number;
  recipe: Recipe;
  ingredients: string[];
  instructions: string[];
}): boolean {
  if (width < 110 || height < 34) {
    return true;
  }

  const wide = width >= 124;
  const splitContent = width >= 96;
  const compact = width < 82;
  const titleLineCount = width >= 132 ? 2 : 3;
  const titleChars = Math.max(16, Math.ceil((recipe.name ?? 'Untitled recipe').length / titleLineCount) + 4);
  const titleLines = splitTitle(recipe.name ?? 'Untitled recipe', titleChars, titleLineCount);
  const mainWidth = wide ? Math.floor(width * 0.68) : width - (compact ? 2 : 4);
  const ingredientWidth = splitContent ? Math.floor(mainWidth * 0.38) : mainWidth;
  const instructionWidth = splitContent ? Math.floor(mainWidth * 0.62) - 4 : mainWidth - 4;
  const descriptionLines = recipe.description ? wrapText(recipe.description, Math.max(24, mainWidth)).length + 1 : 0;
  const nutritionLines = recipe.nutrition
    ? Object.values(recipe.nutrition).filter(Boolean).length * 2 + 3
    : 0;
  const videoUrl = recipeVideoUrl(recipe);
  const videoLines = videoUrl ? wrapText(videoUrl, wide ? 26 : width - 8).length + 5 : 0;
  const secondYieldLines = yieldRows(recipe).length > 1 ? 6 : 0;
  const sidebarLines = 11 + nutritionLines + videoLines + secondYieldLines;
  const contentLines = Math.max(
    estimateWrappedLines(ingredients, Math.max(12, ingredientWidth), '□ ', '  ')
      + countHeadingLines(ingredientRows(recipe), Math.max(12, ingredientWidth)),
    estimateWrappedLines(instructions, Math.max(12, instructionWidth), '00 ', '   ')
      + countHeadingLines(instructionRows(recipe), Math.max(12, instructionWidth)),
    wide ? sidebarLines : 0,
  );
  const stackedSidebarLines = wide ? 0 : sidebarLines;
  const estimatedLines = titleLines.length + descriptionLines + contentLines + stackedSidebarLines + 12;

  return estimatedLines > height;
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <Box flexDirection="column" width={18} marginRight={2} marginBottom={1}>
      <Text color={theme.colors.recipeMuted} bold>
        {label}
      </Text>
      <Text color={theme.colors.recipeText} bold>
        {value}
      </Text>
    </Box>
  );
}

function SidebarCard({
  title,
  children,
}: React.PropsWithChildren<{ title: string }>) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.colors.recipeBorder}
      paddingX={1}
      paddingY={0}
      marginBottom={1}
    >
      <Text color={theme.colors.recipeBorder} bold>
        {title}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {children}
      </Box>
    </Box>
  );
}

function DetailStack({ label, value }: { label: string; value: string }) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color={theme.colors.recipeMuted} bold>
        {label}
      </Text>
      <Text color={theme.colors.recipeText} wrap="wrap">
        {value}
      </Text>
    </Box>
  );
}

function wrapField(label: string, value: string, width: number): string[] {
  return wrapText(value, width, label.padEnd(11), ' '.repeat(11));
}

/** The part that stays in place while the rest scrolls. Its height is exact, so each line must already fit. */
function buildCompactHeader(recipe: Recipe, sourceHost: string, width: number, maxLines: number) {
  const host = wrapText(sourceHost, width);
  const times = [
    ...wrapField('Prep Time', formatTimeValue(recipe.prepTime), width),
    ...wrapField('Cook Time', formatTimeValue(recipe.cookTime), width),
    ...wrapField('Total Time', formatTimeValue(recipe.totalTime), width),
  ];
  const blankLines = 2;
  const titleRoom = Math.max(1, maxLines - host.length - times.length - blankLines);
  const title = splitTitle(recipe.name ?? 'Untitled recipe', width, titleRoom);

  return { title, host, times, height: title.length + host.length + times.length + blankLines };
}

function buildCompactYieldLines(recipe: Recipe, contentWidth: number): string[] {
  const lines = yieldRows(recipe).flatMap(({ label, value }) => wrapField(label, value, contentWidth));
  return lines.length > 0 ? [...lines, ''] : [];
}

function buildCompactBodyLines(
  sourceHost: string,
  sourceLabel: string,
  contentWidth: number,
  ingredients: RecipeRow[],
  instructions: RecipeRow[],
  videoUrl?: string,
): string[] {
  const lines: string[] = [];
  const pushRow = ({ text, heading }: RecipeRow, marker: string, indent: string) => {
    if (heading) lines.push(...wrapText(heading, contentWidth, SECTION_MARKER));
    lines.push(...wrapText(text, contentWidth, marker, indent), '');
  };

  lines.push('Ingredients');
  lines.push(buildRule(contentWidth, contentWidth));
  lines.push('');

  if (ingredients.length === 0) {
    lines.push(...wrapText('No ingredients were detected.', contentWidth), '');
  } else {
    for (const ingredient of ingredients) pushRow(ingredient, '□ ', '  ');
  }

  lines.push('Instructions');
  lines.push(buildRule(contentWidth, contentWidth));
  lines.push('');

  if (instructions.length === 0) {
    lines.push(...wrapText('No instructions were detected.', contentWidth));
  } else {
    instructions.forEach((step, index) => {
      pushRow(step, `${String(index + 1).padStart(2, '0')} `, '   ');
    });
  }

  lines.push('');
  if (videoUrl) lines.push(...wrapText(`Video  ${theme.symbols.dot}  ${videoUrl}`, contentWidth));
  lines.push(...wrapText(`${sourceLabel}  ${theme.symbols.dot}  ${sourceHost}`, contentWidth));
  lines.push(...wrapText('View original recipe', contentWidth));

  return lines;
}

export function buildCompactFooter(width: number, scrollOffset: number, maxScroll: number): string {
  const location = maxScroll > 0 ? `${scrollOffset + 1}/${maxScroll + 1}` : '1/1';

  if (width >= 116) {
    return `${location}  ${theme.symbols.dot}  ↑↓ scroll  ${theme.symbols.dot}  s save  ${theme.symbols.dot}  c copy  ${theme.symbols.dot}  e export  ${theme.symbols.dot}  n new  ${theme.symbols.dot}  q/esc quit`;
  }

  if (width >= 96) {
    return `${location}  ${theme.symbols.dot}  ↑↓ scroll  ${theme.symbols.dot}  s/c/e  ${theme.symbols.dot}  ctrl+t theme  ${theme.symbols.dot}  n new  ${theme.symbols.dot}  q/esc quit`;
  }

  if (width >= 58) {
    return `${location}  ${theme.symbols.dot}  ↑↓ scroll  ${theme.symbols.dot}  ctrl+t theme  ${theme.symbols.dot}  q/esc quit`;
  }

  if (maxScroll > 0) {
    return `${location}  ${theme.symbols.dot}  ↑↓`;
  }

  return `ctrl+t theme  ${theme.symbols.dot}  q/esc quit`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function getSourceLabel(source: Recipe['source']): string {
  switch (source) {
    case 'cloud':
      return 'Parsely cloud';
    case 'cookbook':
      return 'Parsely cookbook';
    case 'browser':
      return 'Page schema';
    default:
      return 'AI rescue';
  }
}

function getNoticeColor(tone: RecipeActionNotice['tone']): string {
  switch (tone) {
    case 'success':
      return theme.colors.success;
    case 'error':
      return theme.colors.error;
    default:
      return theme.colors.secondary;
  }
}

export function RecipeCard({ recipe, width, height, sourceUrl, actionNotice }: RecipeCardProps) {
  const [scrollOffset, setScrollOffset] = useState(0);
  const instructions = instructionRows(recipe);
  const ingredients = ingredientRows(recipe);
  const instructionTexts = instructions.map((step) => step.text);
  const ingredientTexts = ingredients.map((item) => item.text);
  const ingredientKeys = buildOccurrenceKeys(ingredientTexts);
  const instructionKeys = buildOccurrenceKeys(instructionTexts);
  const videoUrl = recipeVideoUrl(recipe);
  const sourceHost = getUrlHost(sourceUrl) || (recipe.isPrivate ? 'private capture' : 'original page');
  const sourceLabel = getSourceLabel(recipe.source);
  const constrained = shouldUseCompactRecipeLayout({
    width,
    height,
    recipe,
    ingredients: ingredientTexts,
    instructions: instructionTexts,
  });

  const compactContentWidth = Math.max(12, width - 4);
  const noticeLines = actionNotice ? wrapText(actionNotice.message, compactContentWidth).length : 0;
  const compactRoom = height - 2 - noticeLines;
  const compactHeader = buildCompactHeader(recipe, sourceHost, Math.max(12, width - 2), compactRoom - MIN_COMPACT_BODY_HEIGHT);
  const yieldLines = buildCompactYieldLines(recipe, compactContentWidth);
  const descriptionLines = recipe.description ? [...wrapText(recipe.description, compactContentWidth), ''] : [];
  const introLineCount = yieldLines.length + descriptionLines.length;
  const compactBodyLines = [
    ...yieldLines,
    ...descriptionLines,
    ...buildCompactBodyLines(sourceHost, sourceLabel, compactContentWidth, ingredients, instructions, videoUrl),
  ];
  const compactBodyHeight = Math.max(1, compactRoom - compactHeader.height);
  const maxScroll = Math.max(0, compactBodyLines.length - compactBodyHeight);
  const visibleBodyLines = compactBodyLines.slice(scrollOffset, scrollOffset + compactBodyHeight);
  const compactBodyKeys = buildOccurrenceKeys(compactBodyLines);

  useEffect(() => {
    setScrollOffset((current) => clamp(current, 0, maxScroll));
  }, [maxScroll]);

  useInput((input, key) => {
    if (!constrained) {
      return;
    }

    if (key.upArrow || input === 'k') {
      setScrollOffset((current) => clamp(current - 1, 0, maxScroll));
      return;
    }

    if (key.downArrow || input === 'j') {
      setScrollOffset((current) => clamp(current + 1, 0, maxScroll));
      return;
    }

    if (key.pageUp) {
      setScrollOffset((current) => clamp(current - compactBodyHeight, 0, maxScroll));
      return;
    }

    if (key.pageDown || input === ' ') {
      setScrollOffset((current) => clamp(current + compactBodyHeight, 0, maxScroll));
    }
  }, { isActive: constrained });

  if (constrained) {
    return (
      <Box flexDirection="column" width="100%" height="100%" paddingX={1}>
        <Box flexDirection="column" flexShrink={0}>
          <Text color={theme.colors.recipeText} bold>{compactHeader.title.join('\n')}</Text>
          <Text color={theme.colors.recipeSubtle}>{compactHeader.host.join('\n')}</Text>
          <Box marginY={1}>
            <Text color={theme.colors.recipeText} bold>{compactHeader.times.join('\n')}</Text>
          </Box>
        </Box>

        <Box flexDirection="column" flexGrow={1} overflowY="hidden">
          <Box flexDirection="column" flexShrink={0}>
            {visibleBodyLines.map((line, index) => {
              const bodyKey = compactBodyKeys[scrollOffset + index];
              const trimmed = line.trim();

              if (!trimmed) {
                return <Text key={bodyKey}> </Text>;
              }

              const lineIndex = scrollOffset + index;
              if (lineIndex < introLineCount) {
                const isYield = lineIndex < yieldLines.length;
                return (
                  <Text key={bodyKey} color={isYield ? theme.colors.recipeText : theme.colors.recipeMuted} bold={isYield}>
                    {line}
                  </Text>
                );
              }

              const heading = trimmed === 'Ingredients' || trimmed === 'Instructions' || line.startsWith(SECTION_MARKER);
              const rule = trimmed === buildRule(compactContentWidth, compactContentWidth);

              return (
                <Text
                  key={bodyKey}
                  color={
                    heading
                      ? theme.colors.recipeBorder
                      : rule
                        ? theme.colors.recipeSoft
                        : line.startsWith('□ ') || /^\d{2}\s/u.test(line)
                          ? theme.colors.recipeText
                          : theme.colors.recipeSubtle
                  }
                  bold={heading || line.startsWith('□ ') || /^\d{2}\s/u.test(line)}
                >
                  {line}
                </Text>
              );
            })}
          </Box>
        </Box>

        {actionNotice && (
          <Box flexShrink={0}>
            <Text color={getNoticeColor(actionNotice.tone)} bold>
              {actionNotice.message}
            </Text>
          </Box>
        )}

        <Box justifyContent="space-between" flexShrink={0}>
          <Text color={theme.colors.recipeMuted}>
            {buildCompactFooter(width, scrollOffset, maxScroll)}
          </Text>
          <Text color={theme.colors.recipePaper}> </Text>
        </Box>
      </Box>
    );
  }

  const wide = width >= 124;
  const splitContent = width >= 96;
  const compact = width < 82;
  const titleLineCount = width >= 132 ? 2 : 3;
  const titleChars = Math.max(16, Math.ceil((recipe.name ?? 'Untitled recipe').length / titleLineCount) + 4);
  const titleLines = splitTitle(recipe.name ?? 'Untitled recipe', titleChars, titleLineCount);
  const heroRule = buildRule(Math.floor(width * (wide ? 0.46 : 0.7)), 62);
  const sectionRule = buildRule(Math.floor(width * (wide ? 0.5 : 0.82)), 58);
  const sidebarWidth = wide ? 30 : '100%';
  const mainWidth = wide ? '68%' : '100%';
  const showBigTitle = width >= 110 && height >= 38;

  return (
    <Box
      flexDirection="column"
      width="100%"
      height="100%"
      paddingX={compact ? 1 : 2}
      paddingY={1}
    >
      <Box flexDirection="column" flexGrow={1}>
        {showBigTitle ? (
          <Box flexDirection="column">
            {titleLines.map((line) => (
              <BigText
                key={line}
                text={line}
                font="tiny"
                colors={[theme.colors.recipeText]}
                lineHeight={0}
              />
            ))}
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text color={theme.colors.recipeText} bold wrap="wrap">
              {recipe.name ?? 'Untitled recipe'}
            </Text>
          </Box>
        )}

        <Text color={theme.colors.recipeSubtle}>
          {sourceHost}
        </Text>

        <Box marginTop={1}>
          <Text color={theme.colors.recipeBorder}>{heroRule}</Text>
        </Box>

        <Box flexDirection={compact ? 'column' : 'row'} marginTop={1} marginBottom={recipe.description ? 1 : 2}>
          <Metric label="Prep Time" value={formatTimeValue(recipe.prepTime)} />
          <Metric label="Cook Time" value={formatTimeValue(recipe.cookTime)} />
          <Metric label="Total Time" value={formatTimeValue(recipe.totalTime)} />
        </Box>

        {recipe.description && (
          <Box marginBottom={2}>
            <Text color={theme.colors.recipeMuted} wrap="wrap">
              {recipe.description}
            </Text>
          </Box>
        )}

        <Box flexDirection={wide ? 'row' : 'column'} gap={3} flexGrow={1}>
          <Box flexDirection="column" flexGrow={1} width={mainWidth}>
            <Box flexDirection={splitContent ? 'row' : 'column'} gap={3} alignItems="flex-end">
              <Box width={splitContent ? '38%' : '100%'}>
                <Text color={theme.colors.recipeBorder} bold>
                  Ingredients
                </Text>
                <Text color={theme.colors.recipeBorder}>
                  {buildRule(16, 16)}
                </Text>
              </Box>
              <Box width={splitContent ? '62%' : '100%'}>
                <Text color={theme.colors.recipeMuted} bold>
                  Instructions
                </Text>
                <Text color={theme.colors.recipeSoft}>
                  {buildRule(22, 22)}
                </Text>
              </Box>
            </Box>
            <Text color={theme.colors.recipeBorder}>{sectionRule}</Text>

            <Box flexDirection={splitContent ? 'row' : 'column'} gap={4} marginTop={1} flexGrow={1}>
              <Box flexDirection="column" width={splitContent ? '38%' : '100%'}>
                {ingredients.length > 0 ? (
                  ingredients.map((item, index) => (
                    <Box key={ingredientKeys[index]} marginBottom={1} flexDirection="column">
                      {item.heading && (
                        <Text color={theme.colors.recipeMuted} bold wrap="wrap">
                          {item.heading}
                        </Text>
                      )}
                      <Box>
                        <Text color={theme.colors.recipeBorder} bold>
                          □
                        </Text>
                        <Text color={theme.colors.recipeText}> </Text>
                        <Text color={theme.colors.recipeText} bold wrap="wrap">
                          {item.text}
                        </Text>
                      </Box>
                    </Box>
                  ))
                ) : (
                  <Text color={theme.colors.recipeMuted}>
                    No ingredients were detected.
                  </Text>
                )}
              </Box>

              <Box flexDirection="column" width={splitContent ? '62%' : '100%'}>
                {instructions.length > 0 ? (
                  instructions.map((step, index) => (
                    <Box key={instructionKeys[index]} marginBottom={1} flexDirection="column">
                      {step.heading && (
                        <Text color={theme.colors.recipeMuted} bold wrap="wrap">
                          {step.heading}
                        </Text>
                      )}
                      <Box>
                        <Box width={4}>
                          <Text color={theme.colors.recipeBorder} bold>
                            {String(index + 1).padStart(2, '0')}
                          </Text>
                        </Box>
                        <Text color={theme.colors.recipeSubtle} wrap="wrap">
                          {step.text}
                        </Text>
                      </Box>
                    </Box>
                  ))
                ) : (
                  <Text color={theme.colors.recipeMuted}>
                    No instructions were detected.
                  </Text>
                )}
              </Box>
            </Box>
          </Box>

          <Box flexDirection="column" width={sidebarWidth} minWidth={wide ? 30 : undefined} marginTop={wide ? 2 : 0}>
            {yieldRows(recipe).map(({ label, value }) => (
              <SidebarCard key={label} title={label}>
                <Text color={theme.colors.recipeText} bold wrap="wrap">
                  {value}
                </Text>
              </SidebarCard>
            ))}

            {videoUrl && (
              <SidebarCard title="Video">
                <Text color={theme.colors.recipeText} wrap="wrap">
                  {videoUrl}
                </Text>
              </SidebarCard>
            )}

            {recipe.nutrition && (
              <SidebarCard title="Nutrition">
                {recipe.nutrition.calories && <DetailStack label="Calories" value={recipe.nutrition.calories} />}
                {recipe.nutrition.fatContent && <DetailStack label="Fat" value={recipe.nutrition.fatContent} />}
                {recipe.nutrition.proteinContent && <DetailStack label="Protein" value={recipe.nutrition.proteinContent} />}
                {recipe.nutrition.carbohydrateContent && <DetailStack label="Carbs" value={recipe.nutrition.carbohydrateContent} />}
                {recipe.nutrition.fiberContent && <DetailStack label="Fiber" value={recipe.nutrition.fiberContent} />}
                {recipe.nutrition.sugarContent && <DetailStack label="Sugar" value={recipe.nutrition.sugarContent} />}
                {recipe.nutrition.sodiumContent && <DetailStack label="Sodium" value={recipe.nutrition.sodiumContent} />}
              </SidebarCard>
            )}

            <SidebarCard title="Kitchen rhythm">
              <DetailStack label="Ingredients" value={String(ingredients.length)} />
              <DetailStack label="Steps" value={String(instructions.length)} />
              <DetailStack label="Timeline" value={formatTimeValue(recipe.totalTime)} />
            </SidebarCard>

            <SidebarCard title="Next actions">
              <Text color={theme.colors.recipeText} bold>
                s
                <Text color={theme.colors.recipeMuted}> save to cookbook</Text>
              </Text>
              <Text color={theme.colors.recipeText} bold>
                c
                <Text color={theme.colors.recipeMuted}> copy markdown</Text>
              </Text>
              <Text color={theme.colors.recipeText} bold>
                e
                <Text color={theme.colors.recipeMuted}> export markdown</Text>
              </Text>
              <Text color={theme.colors.recipeText} bold>
                n
                <Text color={theme.colors.recipeMuted}> new recipe</Text>
              </Text>
              <Text color={theme.colors.recipeText} bold>
                ctrl+t
                <Text color={theme.colors.recipeMuted}> toggle theme</Text>
              </Text>
              <Text color={theme.colors.recipeText} bold>
                q/esc
                <Text color={theme.colors.recipeMuted}> quit</Text>
              </Text>
            </SidebarCard>

            {actionNotice && (
              <Box marginBottom={1}>
                <Text color={getNoticeColor(actionNotice.tone)} bold wrap="wrap">
                  {actionNotice.message}
                </Text>
              </Box>
            )}

            <Box marginTop={1}>
              <Text color={theme.colors.recipeSubtle}>
                {theme.symbols.arrow} View original recipe {theme.symbols.dot} {sourceHost}
              </Text>
            </Box>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
