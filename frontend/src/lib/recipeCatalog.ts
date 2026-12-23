/**
 * Every step the Transform editor offers, grouped the way people look for them, for the "Add a step" picker. Each
 * entry opens one section of the editor's sidebar (`section` = its id, as in `section-<id>`), except the two
 * `special` ones, which open their own builders.
 */
export interface CatalogEntry {
  section: string;
  label: string;
  description: string;
  /** Extra words people might type for it. */
  keywords?: string;
  special?: 'library' | 'join';
}

export interface CatalogGroup {
  title: string;
  entries: CatalogEntry[];
}

export const RECIPE_CATALOG: CatalogGroup[] = [
  {
    title: 'Rows',
    entries: [
      { section: 'filters', label: 'Filter rows', description: 'Keep rows that match a condition', keywords: 'where keep exclude remove' },
      { section: 'rows', label: 'Remove duplicates or blanks', description: 'Drop duplicate rows, rows with blanks, fill blanks, limit', keywords: 'dedupe distinct null empty fill limit' },
      { section: 'dedupeSubset', label: 'Remove duplicates by column', description: 'One row per value of some columns', keywords: 'dedupe distinct unique key' },
      { section: 'sorting', label: 'Sort', description: 'Order rows by one or more columns', keywords: 'order ascending descending' },
      { section: 'topN', label: 'Top N per group', description: 'The first N rows of each group, e.g. 3 largest per customer', keywords: 'head best largest first per' },
      { section: 'sample', label: 'Sample rows', description: 'A random or first-N subset', keywords: 'random subset fraction' },
      { section: 'explode', label: 'Split into rows', description: 'One row per item of a list in a cell', keywords: 'explode unnest list' },
    ],
  },
  {
    title: 'Columns',
    entries: [
      { section: 'columns', label: 'Choose columns', description: 'Keep, hide or reorder columns', keywords: 'select drop remove hide' },
      { section: 'cast', label: 'Change type', description: 'Text, whole number, decimal or true/false', keywords: 'cast convert number integer boolean' },
      { section: 'calculated', label: 'Calculated column', description: 'A new column from a formula', keywords: 'formula expression math derive' },
      { section: 'caseWhen', label: 'If / then column', description: 'A value chosen by conditions', keywords: 'case when if else conditional label' },
      { section: 'coalesce', label: 'First non-blank', description: 'First value that isn\'t blank across columns', keywords: 'coalesce fallback missing' },
      { section: 'concat', label: 'Join text columns', description: 'Glue columns together with a separator', keywords: 'concat combine merge full name' },
    ],
  },
  {
    title: 'Text',
    entries: [
      { section: 'replace', label: 'Find and replace', description: 'Replace text, or a pattern', keywords: 'substitute regex' },
      { section: 'split', label: 'Split column', description: 'Split text into several columns', keywords: 'delimiter separate parts' },
      { section: 'substring', label: 'Part of the text', description: 'Characters from a position', keywords: 'substring left right mid extract' },
    ],
  },
  {
    title: 'Numbers',
    entries: [
      { section: 'numeric', label: 'Round', description: 'Round, floor, ceiling or absolute value', keywords: 'decimal floor ceil abs' },
      { section: 'bin', label: 'Bucket into ranges', description: 'Group numbers into labelled ranges', keywords: 'bin band tier bucket' },
      { section: 'cumsum', label: 'Running total', description: 'Cumulative sum, optionally per group', keywords: 'cumulative sum' },
      { section: 'window', label: 'Rank and row number', description: 'Position of each row within a group', keywords: 'rank dense row number order' },
      { section: 'countMatch', label: 'Count matching rows', description: 'How many rows match a condition, per group', keywords: 'count occurrences frequency' },
    ],
  },
  {
    title: 'Dates',
    entries: [
      { section: 'parseDate', label: 'Parse dates', description: 'Turn text into real dates', keywords: 'date time convert format' },
      { section: 'dateExtract', label: 'Date parts', description: 'Year, month, day, weekday or hour', keywords: 'year month day weekday extract' },
    ],
  },
  {
    title: 'Summarize and reshape',
    entries: [
      { section: 'aggregate', label: 'Group and summarize', description: 'Totals, counts and averages per group', keywords: 'group by aggregate sum count average' },
      { section: 'reshape', label: 'Pivot or unpivot', description: 'Rows to columns, or columns to rows', keywords: 'pivot unpivot melt wide long' },
      { section: 'fillDir', label: 'Fill down or up', description: 'Fill blanks from the row above or below', keywords: 'forward backward ffill bfill' },
    ],
  },
  {
    title: 'Combine',
    entries: [
      { section: 'join', label: 'Join another asset', description: 'Match rows with a second asset', keywords: 'merge lookup combine', special: 'join' },
      { section: 'library', label: 'Library transform', description: 'Any of 124+ components in Eric\'s component library', keywords: 'component catalog more', special: 'library' },
    ],
  },
];

/** Entries whose label, description or keywords contain every word of `query`. */
export function searchCatalog(query: string): CatalogGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return RECIPE_CATALOG;
  return RECIPE_CATALOG
    .map((g) => ({
      ...g,
      entries: g.entries.filter((e) => {
        const hay = `${e.label} ${e.description} ${e.keywords ?? ''} ${g.title}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      }),
    }))
    .filter((g) => g.entries.length > 0);
}
