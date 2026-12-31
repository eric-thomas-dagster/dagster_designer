import { describe, expect, it } from 'vitest';
import { cleanedInRun, cleaningOf, cleaningSteps, expirySteps, fitsCleaning, kindFrom, splitSettings } from './knowledgeCleaning';
import { fitsKnowledgeBaseForm } from './guidedEdit';

const all = { personal: true, repeats: true, days: 30, kind: 'markdown' as const };
const steps = (c = all, saved: any[] = []) => [{ id: 'chunks', op: 'chunk', ...splitSettings({}, c.kind, 'path') }, ...cleaningSteps(c, saved), ...expirySteps(c, saved), { id: 'e', op: 'embed' }, { id: 'w', op: 'write_vector_store' }];

describe('cleaning up the text of a knowledge base', () => {
  it('comes back on screen the way it was saved', () => {
    expect(steps().map((s) => s.op)).toEqual(['chunk', 'sensitivity', 'dedupe', 'stamp', 'embed', 'write_vector_store']);
    expect(cleaningOf(steps())).toEqual(all);
    expect(fitsKnowledgeBaseForm({ steps: steps() })).toBe(true);
    const none = { personal: false, repeats: false, days: null, kind: 'text' as const };
    expect(cleaningOf([{ op: 'chunk' }, { op: 'embed' }])).toEqual(none);
    expect(cleaningSteps(none, steps())).toEqual([]);
    expect(expirySteps(none, steps())).toEqual([]);
  });

  it('keeps settings the screen does not show', () => {
    expect(cleaningSteps(all, [{ id: 'mine', op: 'dedupe', mode: 'exact' }])[1]).toEqual({ id: 'mine', op: 'dedupe', mode: 'exact' });
    expect(splitSettings({ strategy: 'recursive', min_chunk_chars: 20 }, 'text', 'id')).toEqual({ strategy: 'recursive', min_chunk_chars: 20 });
    expect(splitSettings({ strategy: 'code', path_column: 'path', min_chunk_chars: 20 }, 'text', 'id')).toEqual({ min_chunk_chars: 20 });
    expect(splitSettings({}, 'code', 'path')).toEqual({ strategy: 'code', path_column: 'path' });
  });

  it('leaves what it cannot say to the full form', () => {
    expect(fitsCleaning([{ op: 'sensitivity', action: 'tag' }])).toBe(false);
    expect(fitsCleaning([{ op: 'sensitivity' }])).toBe(false);
    expect(fitsCleaning([{ op: 'sensitivity', action: 'redact', detectors: ['email'] }])).toBe(false);
    expect(fitsCleaning([{ op: 'stamp', ttl_days: 3, columns: { team: 'x' } }])).toBe(false);
    expect(fitsCleaning([{ op: 'dedupe', within: ['customer'] }])).toBe(false);
    expect(fitsKnowledgeBaseForm({ steps: [{ id: 'a', op: 'chunk' }, { id: 'b', op: 'dedupe' }, { id: 'c', op: 'embed', source: 'a' }] })).toBe(false);
    expect(fitsKnowledgeBaseForm({ steps: [{ id: 'a', op: 'chunk' }, { id: 'c', op: 'embed', source: 'a' }] })).toBe(true);
    // The switch for old documents is only there with Chroma: nothing else deletes them.
    const dated = (provider: string) => [{ op: 'chunk' }, { op: 'stamp', ttl_days: 3 }, { op: 'embed' }, { op: 'write_vector_store', provider }];
    expect(['chromadb', 'pinecone'].map((p) => fitsKnowledgeBaseForm({ steps: dated(p) }))).toEqual([true, false]);
    expect(fitsKnowledgeBaseForm({ steps: dated('chromadb'), execution_mode: 'sql' })).toBe(false);
  });

  it('guesses the kind of text from where it comes from', () => {
    const lib = (c: string) => `dagster_community_components.${c}Component`;
    expect(kindFrom(lib('GithubDocuments'), { resources: 'files' })).toBe('markdown');
    expect(kindFrom(lib('GithubDocuments'), { resources: 'issues,prs' })).toBe('text');
    expect(kindFrom(lib('DocumentCorpus'), { file_glob: '**/*.md' })).toBe('markdown');
    expect(kindFrom(lib('DocumentCorpus'), { file_glob: '**/*.pdf' })).toBe('text');
    expect(kindFrom(undefined)).toBe('text');
  });

  it('says what a run cleaned up', () => {
    const value = JSON.stringify({ a: { op: 'sensitivity', pii_chunks: 1 }, b: { op: 'dedupe', duplicates_dropped: 1200 }, c: { op: 'write_vector_store', expired_deleted: 2 } });
    expect(cleanedInRun([{ label: 'step_metadata', value }])).toEqual(['personal data found in 1 passage', '1,200 repeated passages left out', '2 old passages deleted']);
    expect(cleanedInRun([{ label: 'step_metadata', value: '{' }])).toEqual([]);
    expect(cleanedInRun(null)).toEqual([]);
  });
});
