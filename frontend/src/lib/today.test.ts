import { expect, it } from 'vitest';
import type { PrimitiveItem, Run } from '@/services/api';
import { comingUp, happened, whenNext } from './today';

const NOW = 1_800_000_000, HOUR = 3600;
const run = (job_name: string, status: string, hoursAgo: number, assets: string[] = []) => ({ run_id: `${job_name}${hoursAgo}`, job_name, status, start_time: NOW - hoursAgo * HOUR, assets }) as unknown as Run;
const agents = [{ id: 'inbox', name: 'inbox', saves: ['inbox_replies', 'inbox_approval'], order: ['replies', 'approval'] }];
const step = { cost: 0.02, seconds: 1, tokens: 1, model: null, tools: [] };
const past = (run_id: string, hoursAgo: number, steps: string[], ok = true) => ({ run_id, at: NOW - hoursAgo * HOUR, ok, cost: 0.02, seconds: 1, tokens: 1, cost_known: true, steps: Object.fromEntries(steps.map((s) => [s, step])) });

it('tells each thing that ran once, without the runs that only look after approvals', () => {
  const { days, items } = happened([run('inbox_pending_approvals_job', 'SUCCESS', 0), run('inbox_approval_resume_job', 'SUCCESS', 1), run('sales_job', 'FAILURE', 2), run('sales_job', 'SUCCESS', 3), run('__ASSET_JOB', 'SUCCESS', 30, ['old'])], [], undefined, NOW);
  expect(days).toBe(1);
  expect(items).toEqual([expect.objectContaining({ name: 'sales_job', times: 2, failed: 1, lastFailed: true, runId: 'sales_job2' })]);
});

it('counts an agent that carried on after a yes as one time, and links the run that finished it', () => {
  const history = { inbox: { more: false, runs: [past('second', 1, ['approval']), past('first', 2, ['replies'])] } };
  const { items } = happened([run('__ASSET_JOB', 'SUCCESS', 2, ['inbox_replies', 'inbox_approval'])], agents, history, NOW);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ agent: 'inbox', times: 1, failed: 0, runId: 'second' });
  expect(items[0].cost).toBeCloseTo(0.04);
});

it('puts what runs now first, and doesn’t call it finished', () => {
  const { items } = happened([run('new_job', 'SUCCESS', 0.1), run('__ASSET_JOB', 'STARTED', 0.5, ['inbox_replies'])], agents, { inbox: { more: false, runs: [past('x', 0.2, ['replies'])] } }, NOW);
  expect(items[0]).toMatchObject({ agent: 'inbox', going: true });
});

it('looks back a week when nothing ran in a day', () => {
  expect(happened([run('sales_job', 'SUCCESS', 50)], [], undefined, NOW)).toMatchObject({ days: 7, items: [{ name: 'sales_job' }] });
  expect(happened([], [], undefined, NOW).items).toEqual([]);
});

it('knows what starts next, only from schedules that are on', () => {
  const s = (name: string, status: string, cron_schedule: string) => ({ name, status, cron_schedule, attributes: { execution_timezone: 'UTC' } }) as unknown as PrimitiveItem;
  const next = comingUp([s('late_schedule', 'RUNNING', '0 23 * * *'), s('off_schedule', 'STOPPED', '* * * * *'), s('soon_schedule', 'RUNNING', '0 * * * *')], NOW);
  expect(next).toHaveLength(2);
  expect(next[0].at).toBeLessThan(next[1].at);
  expect(next[0].at - NOW).toBeLessThanOrEqual(HOUR);
});

it('says when in words', () => {
  const noon = new Date(2026, 11, 28, 12).getTime() / 1000;  // a Monday
  expect(whenNext(noon + HOUR, noon)).toBe('Today at 1:00 PM');
  expect(whenNext(noon + 19 * HOUR, noon)).toBe('Tomorrow at 7:00 AM');
  expect(whenNext(noon + 67 * HOUR, noon)).toBe('Thursday at 7:00 AM');
});
