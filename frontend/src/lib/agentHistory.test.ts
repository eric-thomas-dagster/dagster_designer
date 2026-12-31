import { describe, expect, it } from 'vitest';
import { howLong, isPartOf, money, standsOut, stepsIn, totalsOf, smaller, waysToSpendLess, within, type AgentRun } from './agentHistory';

const step = (cost: number | null, seconds: number | null = 1, tools: string[] = []) => ({ cost, seconds, tokens: 10, model: 'm', tools });
const run = (at: number, cost: number | null, more: Partial<AgentRun> = {}): AgentRun => ({ run_id: `r${at}`, at, ok: true, cost, seconds: 10, tokens: 100, cost_known: true, steps: {}, ...more });
const NOW = 100 * 86_400_000, day = (n: number) => (NOW / 86_400_000 - n) * 86_400;

describe('agent history', () => {
  it('adds up the runs of a period', () => {
    const h = { runs: [run(day(1), 0.2), run(day(3), null, { ok: false, seconds: null, tokens: null }), run(day(20), 0.4)], more: true };
    expect(totalsOf(within(h, 7, NOW))).toMatchObject({ runs: 2, failed: 1, cost: 0.2, seconds: 10 });
    expect(totalsOf(within(h, 30, NOW)).cost).toBeCloseTo(0.6);
    expect([isPartOf(h, 7, NOW), isPartOf(h, 30, NOW)]).toEqual([false, true]);
    expect(totalsOf([])).toMatchObject({ runs: 0, cost: null, tokens: null });
  });
  it('says which step costs the most, and which tools were used', () => {
    const runs = [run(2, 1, { steps: { a: step(0.1), b: step(0.9, 40, ['search', 'search']) } }), run(1, 1, { steps: { a: step(0.1), b: step(0.7, 60, ['read']) } })];
    expect(stepsIn(runs)[0]).toMatchObject({ id: 'b', runs: 2, seconds: 50, models: ['m'], tools: [{ name: 'search', times: 2 }, { name: 'read', times: 1 }] });
    expect(standsOut(runs)).toEqual(['B is 89% of the cost.', 'B takes the longest, 50 s.']);
  });
  it('points at a run that cost much more, and at failures', () => {
    expect(standsOut([run(5, 1), run(4, 0.1), run(3, 0.1), run(2, 0.1)])).toEqual(['The last run cost $1.00, where $0.10 is usual.']);
    expect(standsOut([run(2, null, { ok: false }), run(1, 0.1)])).toEqual(['The last run didn’t finish.']);
    expect(standsOut([run(2, 1, { cost_known: false })])[0]).toMatch(/without a known price/);
  });
  it('finds two steps that read the same long thing', () => {
    const big = (cost: number, tokens: number) => ({ ...step(cost), tokens });
    const runs = [run(1, 1.6, { steps: { document: big(0.82, 389_000), alert: big(0.78, 384_000), title: big(0.01, 500) } })];
    const order = ['title', 'document', 'alert'];
    const ways = waysToSpendLess(runs, () => ['source'], order);
    expect(ways[0].change).toEqual({ step: 'alert', reads: 'document' });
    expect(waysToSpendLess(runs, () => ['source'], ['alert', 'document'])[0].change).toEqual({ step: 'document', reads: 'alert' });
    expect(ways[0].text).toBe('Document and Alert both read the same thing, about 384K tokens each time. If Alert read Document’s answer instead, a run would cost about $0.78 less.');
    expect(ways).toHaveLength(3);
    expect(waysToSpendLess(runs, () => ['source'], [])[0].does).toBe('The second of Document and Alert reads what the first one wrote');
    expect(waysToSpendLess(runs, (s) => (s === 'alert' ? ['document'] : ['source']), order)).toHaveLength(2);
    expect(waysToSpendLess([run(1, 0.1, { steps: { a: big(0.1, 900), b: big(0.1, 900) } })], () => ['source'], ['a', 'b'])).toEqual([]);
  });
  it('knows a smaller model of the same company', () => expect(['claude-sonnet-5-5', 'anthropic/claude-opus-5-6', 'gpt-5.5', 'claude-haiku-5-5', 'mistral-large-latest'].map(smaller)).toEqual(['claude-haiku-5-5', 'anthropic/claude-haiku-5-5', 'gpt-5.4-mini', null, null]));
  it('writes amounts', () => expect([money(0.0012), money(0), money(19.778), howLong(0.2), howLong(75), howLong(264)]).toEqual(['$0.0012', '$0.00', '$19.78', 'under a second', '75 s', '4 min']));
});
