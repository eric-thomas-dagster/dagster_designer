import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compareAll, keepExamples, keptExamples, outcomeOfTry, type Outcome } from './agentCompare';
import { agentsApi } from '@/services/api';

const agent = (told: string) => ({ asset_name_prefix: 'brief', steps: [{ id: 'read', op: 'llm' }, { id: 'write', op: 'llm', system_prompt: told }] });
const answer = (text: string): any => ({ id: 'x', state: 'done', error: null, steps: { read: { state: 'done', text: 'facts', cost: 0.01, seconds: 1 }, write: { state: 'done', text, cost: 0.02, seconds: 2 } } });

const kept: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; } });

describe('comparing an agent’s instructions', () => {
  beforeEach(() => { vi.restoreAllMocks(); for (const k of Object.keys(kept)) delete kept[k]; });

  it('shows what the last step said, and what all of it cost', () => {
    expect(outcomeOfTry(answer('hello'), agent(''))).toMatchObject({ state: 'done', text: 'hello', cost: 0.03, seconds: 3 });
    expect(outcomeOfTry({ id: 'x', state: 'failed', error: 'No key.', steps: {} }, agent(''))).toMatchObject({ state: 'failed', error: 'No key.' });
  });

  it('runs one at a time, and goes on after one that failed', async () => {
    let busy = 0, most = 0, n = 0;
    vi.spyOn(agentsApi, 'tryStart').mockImplementation(async (_p, a, text) => {
      busy++; most = Math.max(most, busy);
      if (n++ === 0) { busy--; throw { response: { data: { detail: 'No.' } } }; }
      return `${a.steps[1].system_prompt}/${text}`;
    });
    vi.spyOn(agentsApi, 'tryStatus').mockImplementation(async (id) => { busy--; return answer(id); });
    const got: Record<string, Outcome> = {};
    await new Promise<void>((done) => { compareAll({ projectId: 'p', versions: [agent('new'), agent('old')], examples: ['a', 'b'], look: true, say: (e, v, o) => { got[`${e}${v}`] = o; }, done, every: 1 }); });
    expect(most).toBe(1);
    expect(got['00']).toEqual({ state: 'failed', error: 'No.' });
    expect([got['01'].text, got['10'].text, got['11'].text]).toEqual(['old/a', 'new/b', 'old/b']);
  });

  it('stops the one that runs, and starts no other', async () => {
    const start = vi.spyOn(agentsApi, 'tryStart').mockResolvedValue('t1');
    vi.spyOn(agentsApi, 'tryStatus').mockResolvedValue({ ...answer(''), state: 'running' });
    const stopped = vi.spyOn(agentsApi, 'tryStop').mockResolvedValue(undefined);
    const stop = compareAll({ projectId: 'p', versions: [agent('')], examples: ['a', 'b'], look: true, say: () => undefined, done: () => undefined, every: 1 });
    await new Promise((r) => setTimeout(r, 15));
    stop();
    await new Promise((r) => setTimeout(r, 15));
    expect(stopped).toHaveBeenCalledWith('t1');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('keeps the examples for next time', () => {
    keepExamples('p', agent(''), ['a', 'b']);
    expect(keptExamples('p', agent(''))).toEqual(['a', 'b']);
    expect(keptExamples('other', agent(''))).toEqual([]);
  });
});
