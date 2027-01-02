import { describe, expect, it } from 'vitest';
import type { PrimitiveItem } from '@/services/api';
import { byGroup, judge, ruleWords, stateWords, worstFirst } from './lateData';

const H = 3600;
const now = Date.parse('2026-12-28T12:00Z') / 1000;
const every = (hours: number, ago: number | null, more: object = {}): PrimitiveItem => ({ name: 'orders', file: '', description: '', asset_key: 'orders', status: 'UNKNOWN', last_updated: ago === null ? null : now - ago * H,
  policy: { type: 'time_window', fail_window_seconds: hours * H, ...more } });
const by = (cron: string, window: number, last: string): PrimitiveItem => ({ ...every(1, 0), last_updated: Date.parse(last) / 1000, policy: { type: 'cron', deadline_cron: cron, lower_bound_delta_seconds: window * H, timezone: 'UTC' } });
const said = (r: PrimitiveItem) => { const j = judge(r, now); return [j.state, stateWords(j, now)]; };

describe('whether data is late', () => {
  it('is in danger in the last part of the time it has, or from when the rule warns', () => {
    expect(said(every(24, 10))).toEqual(['on_time', 'Due in 14 hours']);
    expect(said(every(24, 20))).toEqual(['danger', 'Due in 4 hours']);
    expect(said(every(24, 10, { warn_window_seconds: 8 * H }))).toEqual(['danger', 'Due in 14 hours']);
    expect(said(every(24, 96))).toEqual(['late', 'Late by 3 days']);
  });
  it('knows a daily deadline: updated in time, still to come, and missed', () => {
    expect(said(by('0 7 * * *', 6, '2026-12-28T05:00Z'))).toEqual(['on_time', 'Due in 19 hours']);
    expect(said(by('0 13 * * *', 6, '2026-12-27T12:00Z'))).toEqual(['danger', 'Due in 60 minutes']);
    expect(said(by('0 7 * * *', 6, '2026-12-25T06:00Z'))).toEqual(['late', 'Late by 2 days']);
  });
  it("goes by what Dagster says when it doesn't know the last update", () => {
    expect(said({ ...every(24, null), status: 'DEGRADED' })).toEqual(['late', 'Late']);
    expect(said(every(24, null))).toEqual(['unknown', 'Not known yet']);
  });
  it('says the rule in words', () => {
    expect(ruleWords(every(36, 1))).toBe('At least every 36 hours');
    expect(ruleWords(by('0 7 * * 1-5', 6, '2026-12-28T05:00Z'))).toBe('Every weekday by 7:00 AM UTC');
  });
  it('puts what can still be saved first, and groups with most to look at on top', () => {
    const all = [every(24, 96), every(24, 1), every(24, 20), every(24, 200)].map((r, i) => judge({ ...r, name: `r${i}`, group: i === 1 ? 'fine' : 'trouble' }, now));
    expect([...all].sort(worstFirst).map((j) => j.rule.name)).toEqual(['r2', 'r3', 'r0', 'r1']);
    expect(byGroup(all).map((g) => [g.name, g.look])).toEqual([['trouble', 3], ['fine', 0]]);
  });
});

it('reads a rule from Dagster+ back into the form, or says it can’t', async () => {
  const { asRule } = await import('./lateData');
  expect(asRule({ type: 'time_window', fail_window_seconds: 7200 })).toEqual({ hours: 2 });
  expect(asRule({ type: 'cron', deadline_cron: '5 9 * * 1-5', lower_bound_delta_seconds: 86400, timezone: 'UTC' })).toEqual({ by: '09:05', weekdays: true, timezone: 'UTC' });
  expect(asRule({ type: 'cron', deadline_cron: '0 9 1 * *', lower_bound_delta_seconds: 86400 })).toBeUndefined();
  expect(asRule(null)).toBeUndefined();
});
