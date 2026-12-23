import { describe, expect, it } from 'vitest';
import { RECIPE_CATALOG, searchCatalog } from './recipeCatalog';
import { columnTraits, stepForColumn, STEP_KINDS } from './recipeSteps';
import { computeStepSuggestions } from './transformSuggestions';

const rows = [
  { name: 'Ann', amount: '12', joined: '03/14/2025', tags: 'a,b', phone: '555', mobile: null },
  { name: 'Bo', amount: '7', joined: '04/01/2025', tags: 'b', phone: null, mobile: '777' },
  { name: 'Cy', amount: '30', joined: '12/31/2024', tags: 'a,c', phone: null, mobile: '888' },
  { name: 'Di', amount: '5', joined: '01/02/2025', tags: 'c,d', phone: '111', mobile: null },
];
const cols = Object.keys(rows[0]);

describe('step catalog', () => {
  it('lists every newer step kind', () => {
    const sections = RECIPE_CATALOG.flatMap((g) => g.entries.map((e) => e.section));
    STEP_KINDS.forEach(({ kind }) => expect(sections).toContain(kind));
    expect(new Set(sections).size).toBe(sections.length);
  });
  it('searches labels and keywords', () => {
    expect(searchCatalog('dedupe').flatMap((g) => g.entries.map((e) => e.section))).toEqual(['rows', 'dedupeSubset']);
    expect(searchCatalog('explode').flatMap((g) => g.entries.map((e) => e.section))).toEqual(['explode']);
    expect(searchCatalog('zzz')).toEqual([]);
  });
});

describe('column traits and column-menu steps', () => {
  it('reads numbers as text, dates, lists and blanks', () => {
    expect(columnTraits('amount', rows).numericText).toBe(true);
    expect(columnTraits('joined', rows).dateText).toBe('%m/%d/%Y');
    expect(columnTraits('tags', rows).listDelimiter?.delimiter).toBe(',');
    expect(columnTraits('phone', rows).blanks).toBe(2);
    expect(columnTraits('name', rows).dateText).toBeNull();
  });
  it('aims a new step at the column', () => {
    expect(stepForColumn('cast', 'amount', cols, rows)).toEqual({ kind: 'cast', column: 'amount', to: 'integer' });
    expect(stepForColumn('parseDate', 'joined', cols, rows)).toMatchObject({ column: 'joined', format: '%m/%d/%Y' });
    expect(stepForColumn('coalesce', 'phone', cols, rows)).toMatchObject({ columns: ['phone', 'mobile'] });
    expect(stepForColumn('topN', 'amount', cols, rows)).toMatchObject({ orderBy: 'amount', descending: true });
  });
});

describe('step suggestions follow the recipe', () => {
  it('suggests each newer step once, and drops it once taken', () => {
    const ids = computeStepSuggestions(rows, cols, []).map((s) => s.id);
    expect(ids).toEqual(['step-cast-amount', 'step-date-joined', 'step-explode-tags', 'step-coalesce-phone-mobile']);
    const after = computeStepSuggestions(rows, cols, [{ kind: 'cast', column: 'amount', to: 'integer' }, { kind: 'coalesce', columns: ['phone', 'mobile'], into: 'p' }]);
    expect(after.map((s) => s.id)).toEqual(['step-date-joined', 'step-explode-tags']);
  });
});
