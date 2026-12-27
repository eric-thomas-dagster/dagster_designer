import { describe, it, expect } from 'vitest';
import { docCentres, docsFromRun, docsFromStore, isKnowledgeBase, markWords } from './knowledgePreview';

const p = (id: string, source: string) => ({ id, source, title: source.toUpperCase(), text: 't', url: null });

describe('what a knowledge base holds', () => {
  it('is only for knowledge base steps', () => {
    expect(isKnowledgeBase('dagster_community_components.ContextEngineeringPipelineComponent')).toBe(true);
    expect(isKnowledgeBase('dagster_community_components.KnowledgeGraphBuilderComponent')).toBe(false);
  });

  it('reads the documents a run recorded, with the ones that failed first', () => {
    const summary = [{ doc_id: 'a', chunks: 2, status: 'indexed', reason: null }, { doc_id: 'https://x.example/b', chunks: 0, status: 'failed', reason: 'no text' }];
    const run = docsFromRun([{ label: 'document_summary', value: JSON.stringify(summary) }, { label: 'document_count', value: 40 }])!;
    expect(run.docs.map((d) => [d.source, d.passages, d.problem, d.url])).toEqual([['https://x.example/b', 0, 'no text', 'https://x.example/b'], ['a', 2, undefined, null]]);
    expect([run.totalDocs, run.totalPassages]).toEqual([40, 2]);
    for (const m of [undefined, [], [{ label: 'document_summary', value: '{' }]]) expect(docsFromRun(m)).toBeNull();
  });

  it('marks the words of a question, not the small ones', () => {
    const hits = (text: string, q: string) => markWords(text, q).filter((x) => x.hit).map((x) => x.text);
    expect(hits('Refunds take 5 days. The prefund is not one.', 'How long does a refund take?')).toEqual(['Refunds', 'take']);
    expect(markWords('What is (this)?', 'what is this (')).toEqual([{ text: 'What is (this)?', hit: false }]);
    expect(markWords('a b', '').map((x) => x.text).join('')).toBe('a b');
  });

  it('groups the passages in the store by document', () => {
    const passages = [p('1', 'a'), p('2', 'b'), p('3', 'b')];
    expect(docsFromStore(passages).map((d) => [d.title, d.passages])).toEqual([['B', 2], ['A', 1]]);
    const at = new Map([['1', { x: 5, y: 5 }], ['2', { x: 0, y: 0 }], ['3', { x: 10, y: 20 }]]);
    expect(docCentres(passages, at)[0]).toEqual({ source: 'b', title: 'B', x: 5, y: 10 });
  });
});
