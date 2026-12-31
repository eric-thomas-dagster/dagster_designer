import { afterEach, expect, it, vi } from 'vitest';
import { checksIn, EMPTY, problemOf, saveChecks, toGolden, toRow } from './knowledgeChecks';

const P = 'dagster_community_components.';
const KB = { id: 'docs', component_type: `${P}ContextEngineeringPipelineComponent`, attributes: { asset_name: 'docs', steps: [{ op: 'embed' }, { op: 'write_vector_store', provider: 'chromadb' }] } };
const ASKS = { golden_set: [{ question: 'How long?', expected_terms: ['30 days'] }], k: 5, min_score: 0.6 };
const saves = () => {
  const calls: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: any) => { calls.push([url, JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ assets_regenerated: true }) }; });
  return calls;
};
afterEach(() => vi.unstubAllGlobals());

it('says what a question still needs, and leaves out empty ones', () => {
  expect(problemOf([EMPTY])).toBe('Add at least one question.');
  expect(problemOf([{ ...EMPTY, words: 'x' }])).toContain('no question');
  expect(problemOf([{ ...EMPTY, question: 'How long?', pages: 'returns' }])).toContain('“How long?” needs a word');
  const rows = [{ question: ' How long? ', words: '30 days, receipt,, 30 days', pages: '' }, EMPTY];
  expect(problemOf(rows)).toBeNull();
  expect(toGolden(rows, [{ question: 'How long?', expected_terms: ['old'], entity: 'Returns' } as any])).toEqual([{ question: 'How long?', expected_terms: ['30 days', 'receipt'], entity: 'Returns' }]);
  expect(toRow({ question: 'q', expected_terms: ['a', 'b'], expected_sources: ['p'] })).toEqual({ question: 'q', words: 'a, b', pages: 'p' });
});

it('adds the check with the search it goes through, and only changes the questions of one that is there', async () => {
  const calls = saves();
  await saveChecks('p', [KB], 'docs', ASKS);
  const [url, body] = calls[calls.length - 1];
  expect(calls.some(([u]) => u.includes('knowledge_search_server'))).toBe(true);
  expect(url).toContain('knowledge_base_eval');
  expect(body.config).toMatchObject({ name: 'docs_eval', asset_name: 'docs_eval', search_resource_key: 'docs_lookup_search', upstream_asset_key: 'docs', ...ASKS });
  calls.length = 0;
  const mine = { id: 'mine', component_type: `${P}KnowledgeBaseEvalComponent`, attributes: { asset_name: 'quality', upstream_asset_key: 'docs', search_resource_key: 's', regression_pct: 5 } };
  expect(checksIn([KB, mine], 'docs')).toBe(mine);
  await saveChecks('p', [KB, mine], 'docs', ASKS);
  expect(calls).toHaveLength(1);
  expect(calls[0][1].config).toEqual({ ...mine.attributes, ...ASKS, name: 'mine' });
});
