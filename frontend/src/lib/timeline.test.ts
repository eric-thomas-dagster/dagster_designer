import { describe, expect, it } from 'vitest';
import type { Automation, PastTick } from '@/services/api';
import { keyOf, timeline } from './timeline';

const now = Date.parse('2026-12-28T12:00Z') / 1000;
const DAY = 86_400;
const make = (name: string, on: boolean, cron?: string): Automation => ({ name, on, cron, kind: cron ? 'schedule' : 'sensor', code_location: 'shop', repository: 'r', timezone: 'UTC' });
const tick = (hoursAgo: number, status: PastTick['status'], run?: string): PastTick => ({ at: now - hoursAgo * 3600, status, why: null, problem: null, runs: run ? [{ id: `${run}-${hoursAgo}`, status: run }] : [] });

describe('the timeline', () => {
  it('has what happened before now and what is coming after it', () => {
    const daily = make('daily', true, '0 6 * * *');
    const [line] = timeline([daily], { [keyOf(daily)]: [tick(6, 'SUCCESS', 'SUCCESS')] }, now, DAY);
    expect(line.marks.map((m) => [m.tone, m.left < 0.5])).toEqual([['good', true], ['next', false]]);
    expect(line.next).toBe(now + 18 * 3600);
  });
  it('shows times close together as one mark, by the worst of them', () => {
    const often = make('often', true);
    const [line] = timeline([often], { [keyOf(often)]: [tick(5.1, 'SUCCESS', 'SUCCESS'), tick(5.2, 'SUCCESS', 'FAILURE'), tick(5.3, 'SUCCESS', 'SUCCESS')] }, now, DAY);
    expect(line.marks).toHaveLength(1);
    expect(line.marks[0]).toMatchObject({ tone: 'bad', count: 3 });
  });
  it('only says when one that is off would run, and puts it last', () => {
    const lines = timeline([make('a_off', false, '0 6 * * *'), make('z_on', true, '0 6 * * *')], {}, now, DAY);
    expect(lines.map((l) => [l.automation.name, l.marks[0].tone, l.next !== null])).toEqual([['z_on', 'next', true], ['a_off', 'off', false]]);
  });
});
