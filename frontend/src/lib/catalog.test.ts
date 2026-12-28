import { describe, expect, it } from 'vitest';
import { ago, ownTags, tagWords } from './catalog';

describe('catalog', () => {
  it('leaves out the tags of tools', () => expect(ownTags(['dagster-community/agentic-pipeline=care', 'dagster/storage_kind=x', 'team=sales', 'pii='])).toEqual(['team=sales', 'pii=']));
  it('says a tag in words', () => expect(['team=sales', 'pii=', 'pii', 'domain: web'].map(tagWords)).toEqual(['team: sales', 'pii', 'pii', 'domain: web']));
  it('says how long ago', () => expect([10, 60, 7300, 86_400 * 6, 86_400 * 70].map((s) => ago(1e9 - s, 1e12))).toEqual(['just now', '1 minute ago', '2 hours ago', '6 days ago', '2 months ago']));
});
