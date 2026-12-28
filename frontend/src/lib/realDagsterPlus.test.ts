import { describe, expect, it } from 'vitest';
import { lineEnds } from './graphLayout';
import { lineWords, mapGroup, placeGroups, tellGroupsApart } from './mapGroups';
import { usedBy } from './liveConnections';
import { passedOf } from './status';
import { describeWhen, whenOf } from './quickSchedule';

const at = (group_name: string, code_location?: string) => ({ data: { group_name, code_location } });

describe('a deployment with many code locations', () => {
  it('draws the same group name in two of them as two groups', () => {
    expect(tellGroupsApart([at('ingestion', 'a'), at('ingestion', 'b'), at('marts', 'a')]).map(mapGroup)).toEqual(['ingestion · a', 'ingestion · b', 'marts']);
    expect(tellGroupsApart([at('ingestion'), at('ingestion')]).map(mapGroup)).toEqual(['ingestion', 'ingestion']);
  });
  it('says who uses a connection', () => {
    const none = { steps: [], pipelines: [], automations: [], inside: [] };
    expect(usedBy(none)).toContain("doesn't list");
    expect(usedBy({ ...none, steps: ['orders'], pipelines: ['nightly'] })).toBe('Used by orders');
    expect(usedBy({ ...none, steps: ['a', 'b', 'c', 'd'], inside: ['x'] })).toBe('Used by 4 steps and 1 other connection');
  });
  it("doesn't count a skipped check as one that didn't pass", () => {
    expect(passedOf(['skipped', 'skipped', 'success'])).toBe('1 of 1 passed');
    expect(passedOf(['skipped'])).toBe('Skipped 1 time');
    expect(passedOf(['failure', 'success'])).toBe('1 of 2 passed');
  });
  it.each([
    ['*/10 * * * *', 'Runs every 10 minutes'],
    ['0 6 5 * *', 'Runs every month on day 5 at 6:00 AM'],
    ['0 9,17 * * *', 'Runs every day at 9:00 AM and 5:00 PM'],
    ['0 8 * * 1,3', 'Runs every Monday and Wednesday at 8:00 AM'],
    ['*/5 7-19 * * 1-5', 'Runs every 5 minutes from 7:00 AM to 7:55 PM, Monday to Friday'],
    ['15 */6 * * *', 'Runs every 6 hours, 15 minutes past'],
  ])('says %s in words', (cron, words) => expect(describeWhen(whenOf(cron))).toContain(words));
  it('leaves a cron it has no words for as it is', () => expect(describeWhen(whenOf('*/7 7-19 1 2 1-5'))).toContain('*/7 7-19 1 2 1-5'));
  it("keeps each project's groups together, apart from the others", () => {
    const box = (id: string) => ({ id, width: 200, height: 100 });
    const at = placeGroups(['a1', 'b1', 'a2', 'b2', 'a3', 'x', 'y'].map(box), { a2: new Map([['a1', 1]]), a3: new Map([['a2', 1], ['a1', 1]]), b2: new Map([['b1', 1]]), a1: new Map([['a3', 1]]) }, 100, 40);
    const all = Object.entries(at);
    expect(all).toHaveLength(7);
    for (const [i, p] of all) for (const [j, q] of all) if (i < j) expect(Math.abs(p.x - q.x) >= 200 || Math.abs(p.y - q.y) >= 100, `${i} covers ${j}`).toBe(true);
    const room = (ids: string[]) => ({ x0: Math.min(...ids.map((i) => at[i].x)), x1: Math.max(...ids.map((i) => at[i].x + 200)), y0: Math.min(...ids.map((i) => at[i].y)), y1: Math.max(...ids.map((i) => at[i].y + 100)) });
    const a = room(['a1', 'a2', 'a3']), b = room(['b1', 'b2']);
    expect(a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0).toBe(true);
    expect(at.b1.x).toBeLessThan(at.b2.x);
    expect(at.x.y).toBeGreaterThanOrEqual(Math.max(a.y1, b.y1));
  });
  it('runs two groups that feed each other in the direction most of their lines go', () => {
    const box = (id: string) => ({ id, width: 200, height: 100 });
    for (const names of [['default', 'pulse'], ['pulse', 'default']]) {
      const at = placeGroups(names.map(box), { default: new Map([['pulse', 4]]), pulse: new Map([['default', 1]]) }, 100, 40);
      expect(at.pulse.x).toBeLessThan(at.default.x);
    }
  });
  it('says what a line stands for, in both directions when there are two', () => {
    expect(lineWords('__group__::a', '__group__::b', 1)).toBe('a → b: 1 connection');
    expect(lineWords('__group__::a', '__group__::b', 4, 1)).toBe('a → b: 4 connections\nb → a: 1 connection');
  });
  it('draws a line that has to go back between the sides that face each other', () => {
    expect(lineEnds({ sourceX: 700, sourceY: 50, targetX: 0, targetY: 60 }, 200, 200)).toEqual({ sourceX: 500, sourceY: 50, targetX: 200, targetY: 60, back: true });
    expect(lineEnds({ sourceX: 200, sourceY: 50, targetX: 500, targetY: 60 }, 200, 200)).toEqual({ sourceX: 200, sourceY: 50, targetX: 500, targetY: 60, back: false });
  });
  it('places a very large deployment quickly', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `g${i}`);
    const before = Object.fromEntries(ids.map((id, i) => [id, new Map<string, number>(i % 10 ? [[ids[i - 1], 1]] : [])]));
    const t = performance.now();
    placeGroups(ids.map((id) => ({ id, width: 200, height: 100 })), before, 100, 40);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});
