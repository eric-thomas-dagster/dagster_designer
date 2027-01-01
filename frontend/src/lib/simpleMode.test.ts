import { describe, expect, it } from 'vitest';
import {
  SIMPLE_MODE_KEY,
  NAV_META,
  buildNavGroups,
  getShowAdvanced,
  plainLabel,
  resolveSimpleMode,
  setShowAdvanced,
  setSimpleMode,
} from './simpleMode';

function memStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    map: m,
  };
}

describe('resolveSimpleMode', () => {
  it('is on for someone who never used Designer, and saves that', () => {
    const s = memStorage();
    expect(resolveSimpleMode(s)).toBe(true);
    expect(s.map.get(SIMPLE_MODE_KEY)).toBe('1');
  });
  it('is off for an existing user, who keeps the view they know', () => {
    const s = memStorage({ 'designer:last-seen-version': '0.9.0' });
    expect(resolveSimpleMode(s)).toBe(false);
    expect(s.map.get(SIMPLE_MODE_KEY)).toBe('0');
  });
  it('decides once: keys written later do not flip it', () => {
    const s = memStorage();
    expect(resolveSimpleMode(s)).toBe(true);
    s.setItem('nav.collapsed', '1');
    expect(resolveSimpleMode(s)).toBe(true);
  });
  it('an explicit choice wins', () => {
    const s = memStorage({ 'nav.collapsed': '0' });
    setSimpleMode(true, s);
    expect(resolveSimpleMode(s)).toBe(true);
    setSimpleMode(false, s);
    expect(resolveSimpleMode(s)).toBe(false);
  });
  it('defaults on when there is no storage', () => {
    expect(resolveSimpleMode(null)).toBe(true);
  });
});

describe('advanced switch', () => {
  it('is off until turned on', () => {
    const s = memStorage();
    expect(getShowAdvanced(s)).toBe(false);
    setShowAdvanced(true, s);
    expect(getShowAdvanced(s)).toBe(true);
  });
});

describe('plainLabel', () => {
  it('swaps Dagster words only in Simple mode', () => {
    expect(plainLabel('Materialize', true)).toBe('Run');
    expect(plainLabel('Asset', true)).toBe('Table or file');
    expect(plainLabel('Materialize', false)).toBe('Materialize');
    expect(plainLabel('Something else', true)).toBe('Something else');
  });
});

const ITEMS = [
  'home', 'assets', 'catalog', 'templates', 'ingestions', 'agents', 'activate', 'apps', 'dbt', 'monitors', 'alerts', 'runs', 'primitives', 'library', 'code', 'resources',
].map((value) => ({ value, label: value }));

describe('buildNavGroups', () => {
  it('outside Simple mode is one flat list in the original order, with every tab', () => {
    const groups = buildNavGroups(ITEMS, { simple: false, showAdvanced: false });
    expect(groups).toHaveLength(1);
    expect(groups[0].heading).toBe('');
    expect(groups[0].items.map((i) => i.value)).toEqual(ITEMS.map((i) => i.value));
    expect(groups[0].items.find((i) => i.value === 'primitives')!.label).toBe('Automation');
  });
  it('shows dbt without the advanced tabs when the project has dbt in it', () => {
    const shown = (hasDbt: boolean) => buildNavGroups(ITEMS, { simple: true, showAdvanced: false, hasDbt }).find((g) => g.items.some((i) => i.value === 'dbt'))?.id;
    expect(shown(true)).toBe('top');
    expect(shown(false)).toBeUndefined();
  });
  it('in Simple mode groups under plain headings and hides the advanced tabs', () => {
    const groups = buildNavGroups(ITEMS, { simple: true, showAdvanced: false });
    expect(groups.map((g) => g.heading)).toEqual(['', 'Sources', 'Steps', 'Outputs', 'Schedule', 'Checks & alerts', 'Run history']);
    const values = groups.flatMap((g) => g.items.map((i) => i.value));
    for (const hidden of ['code', 'dbt', 'library']) expect(values).not.toContain(hidden);
    const byGroup = Object.fromEntries(groups.map((g) => [g.id, g.items.map((i) => i.value)]));
    expect(byGroup.top).toEqual(['home', 'assets', 'catalog', 'templates']);
    expect(byGroup.sources).toEqual(['ingestions', 'resources']);
    expect(byGroup.steps).toEqual(['agents']);
    expect(byGroup.outputs).toEqual(['activate', 'apps']);
    expect(byGroup.schedule).toEqual(['primitives']);
    expect(byGroup.checks).toEqual(['monitors', 'alerts']);
    expect(groups.flatMap((g) => g.items).find((i) => i.value === 'primitives')!.label).toBe('Schedules & triggers');
    expect(groups.flatMap((g) => g.items).find((i) => i.value === 'assets')!.label).toBe('Map');
  });
  it('the Advanced switch brings the developer tabs back under their own heading', () => {
    const groups = buildNavGroups(ITEMS, { simple: true, showAdvanced: true });
    const adv = groups.find((g) => g.id === 'advanced')!;
    expect(adv.heading).toBe('Advanced');
    expect(adv.items.map((i) => i.value).sort()).toEqual(['code', 'dbt', 'library']);
  });
  it('keeps the tab ids and passes through extra fields', () => {
    const groups = buildNavGroups([{ value: 'runs', label: 'Runs', extra: 1 }], { simple: true, showAdvanced: false });
    expect(groups[0].items[0]).toMatchObject({ value: 'runs', extra: 1 });
  });
  it('every tab has a one-line description', () => {
    for (const [id, meta] of Object.entries(NAV_META)) {
      expect(meta.description.length, id).toBeGreaterThan(10);
      expect(meta.description.includes('\n'), id).toBe(false);
    }
  });
});

describe('component words', () => {
  it('says component types and categories in words', async () => {
    const { categoryLabel, componentTypeWords } = await import('./simpleMode');
    expect(componentTypeWords('dagster_community_components.DataframeFromCsvComponent')).toBe('Dataframe from csv');
    expect(componentTypeWords('x.LLMPromptComponent')).toBe('LLM prompt');
    expect(categoryLabel('reverse_etl', true)).toBe('Send data out');
    expect(categoryLabel('reverse_etl', false)).toBe('Reverse ETL');
    expect(categoryLabel('ai', false)).toBe('AI');
  });
});
