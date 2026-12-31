import { describe, it, expect } from 'vitest';
import { fitsKnowledgeBaseForm, keepOtherSettings } from './guidedEdit';

describe('keepOtherSettings', () => {
  const saved = { asset_name: 'a', group_name: 'ml', owners: ['me'], language: 'fr', model_size: 'base' };
  it('keeps what the screen does not show', () => {
    expect(keepOtherSettings(saved, { asset_name: 'a', model_size: 'large', language: 'de' }, ['language']))
      .toEqual({ asset_name: 'a', group_name: 'ml', owners: ['me'], language: 'de', model_size: 'large' });
  });
  it('lets the screen clear what it does show', () => {
    expect(keepOtherSettings(saved, { asset_name: 'a' }, ['language'])).not.toHaveProperty('language');
  });
});

describe('fitsKnowledgeBaseForm', () => {
  const steps = (...ops: string[]) => ({ steps: ops.map((op) => ({ op })) });
  it('takes the steps the screen has, once each', () => {
    expect(fitsKnowledgeBaseForm(steps('chunk', 'embed', 'write_vector_store'))).toBe(true);
    expect(fitsKnowledgeBaseForm(steps('chunk', 'classify', 'embed'))).toBe(true);
    expect(fitsKnowledgeBaseForm(steps('chunk', 'dedupe', 'classify', 'embed'))).toBe(true);
    expect(fitsKnowledgeBaseForm({})).toBe(true);
  });
  it('leaves anything else to the full form', () => {
    expect(fitsKnowledgeBaseForm(steps('chunk', 'classify', 'classify', 'embed'))).toBe(false);
    expect(fitsKnowledgeBaseForm(steps('chunk', 'enrich', 'embed'))).toBe(false);
    expect(fitsKnowledgeBaseForm({ steps: 'chunk' })).toBe(false);
  });
});
