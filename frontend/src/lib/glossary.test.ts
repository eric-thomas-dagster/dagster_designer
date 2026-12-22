import { describe, expect, it } from 'vitest';
import { GLOSSARY, lookupTerm } from './glossary';

describe('glossary', () => {
  it('covers the terms newcomers hit first', () => {
    for (const k of ['asset', 'materialize', 'partition', 'sensor', 'resource', 'schedule', 'run', 'code_location', 'yaml']) {
      expect(lookupTerm(k), k).toBeDefined();
    }
    expect(Object.keys(GLOSSARY).length).toBeGreaterThanOrEqual(15);
  });
  it('finds a term by key or displayed word, any case, singular or plural', () => {
    expect(lookupTerm('Asset')).toBe(GLOSSARY.asset);
    expect(lookupTerm('assets')).toBe(GLOSSARY.asset);
    expect(lookupTerm('Asset check')).toBe(GLOSSARY.asset_check);
    expect(lookupTerm('code-location')).toBe(GLOSSARY.code_location);
    expect(lookupTerm('Partitions')).toBe(GLOSSARY.partition);
  });
  it('returns nothing for unknown words', () => {
    expect(lookupTerm('banana')).toBeUndefined();
    expect(lookupTerm('constructor')).toBeUndefined();
  });
  it('explains in plain words: short, and without the jargon it explains away', () => {
    for (const [k, e] of Object.entries(GLOSSARY)) {
      expect(e.plain.length, k).toBeLessThan(200);
      expect(/\b(op|ops|IO manager|definitions|dg dev)\b/i.test(e.plain), k).toBe(false);
    }
  });
});
