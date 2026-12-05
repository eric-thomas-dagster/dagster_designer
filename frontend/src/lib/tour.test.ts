import { describe, expect, it } from 'vitest';
import { TOUR_STEPS, dwellMs, pickTourAsset, pickVoiceName } from './tour';

describe('tour steps', () => {
  it('has unique ids and only known action ids', () => {
    expect(new Set(TOUR_STEPS.map((s) => s.id)).size).toBe(TOUR_STEPS.length);
    const ok = /^(view:(assets|ingestions|dbt|monitors)|ai:focus|tour:(close-asset|select-asset|view-graph|view-catalog))$/;
    for (const s of TOUR_STEPS) for (const a of s.actions ?? []) expect(a).toMatch(ok);
  });
  it('keeps narration speakable: no code symbols', () => {
    for (const s of TOUR_STEPS) expect(s.narration).not.toMatch(/[`{}<>_]/);
  });
});

describe('dwellMs', () => {
  it('scales with length and has a floor', () => {
    expect(dwellMs('hi')).toBe(4000);
    expect(dwellMs('x'.repeat(400))).toBeGreaterThan(dwellMs('x'.repeat(100)));
  });
});

describe('pickVoiceName', () => {
  it('prefers premium, then enhanced, then a known good voice, then any English one', () => {
    expect(pickVoiceName([{ name: 'Samantha', lang: 'en-US' }, { name: 'Ava (Premium)', lang: 'en-US' }])).toBe('Ava (Premium)');
    expect(pickVoiceName([{ name: 'Fred', lang: 'en-US' }, { name: 'Samantha', lang: 'en-US' }])).toBe('Samantha');
    expect(pickVoiceName([{ name: 'Thomas', lang: 'fr-FR' }, { name: 'Fred', lang: 'en-US' }])).toBe('Fred');
    expect(pickVoiceName([{ name: 'Thomas', lang: 'fr-FR' }])).toBeNull();
  });
});

describe('pickTourAsset', () => {
  it('picks the best-connected asset node', () => {
    const nodes = [{ id: 'a', type: 'asset' }, { id: 'b', type: 'asset' }, { id: 'c', type: 'asset' }, { id: 'comp', type: 'component' }];
    const edges = [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'comp', target: 'b' }];
    expect(pickTourAsset(nodes, edges)).toBe('b');
    expect(pickTourAsset([], [])).toBeNull();
  });
});
