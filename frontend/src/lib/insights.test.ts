import { describe, expect, it } from 'vitest';
import type { Automation, PrimitiveItem, Run } from '@/services/api';
import type { AgentHistory } from './agentHistory';
import { asDagsterSays, byLevel, dagsterOff, fromAgents, fromChecks, fromDrafts, fromMade, fromRuns, fromSchedules, neverRun } from './insights';

const NOW = 1_800_000_000, HOUR = 3600;
const run = (job_name: string, status: string, hoursAgo: number, id = `${job_name}${hoursAgo}`) => ({ run_id: id, job_name, status, start_time: NOW - hoursAgo * HOUR, assets: [] }) as unknown as Run;
const item = (name: string, status: string) => ({ name, status }) as unknown as PrimitiveItem;

describe('what needs a look', () => {
  it('tells of a pipeline whose last run failed, not of one that works again', () => {
    const all = fromRuns([run('sales_job', 'FAILURE', 1), run('fine_job', 'SUCCESS', 1), run('sales_job', 'FAILURE', 5), run('fine_job', 'FAILURE', 6), run('sales_job', 'SUCCESS', 30)], NOW);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ level: 'now', go: { to: 'run', runId: 'sales_job1' } });
    expect(all[0].title).toContain('failed the last 2 times it ran');
    expect(all[0].text).toContain('It last worked');
  });

  it('doesn’t count a run that is still going', () => {
    expect(fromRuns([run('sales_job', 'STARTED', 0), run('sales_job', 'SUCCESS', 2)], NOW)).toEqual([]);
  });

  it('tells many together', () => {
    const all = fromRuns(['a', 'b', 'c', 'd', 'e'].map((n) => run(`${n}_job`, 'FAILURE', 1)), NOW);
    expect(all).toHaveLength(4);
    expect(all[3].title).toBe('2 more pipelines failed the last time they ran');
  });

  it('keeps a check that didn’t pass apart from one that couldn’t run', () => {
    const c = (label: string, last_status: string | null) => ({ label, target_asset_keys: ['orders'], last_status, last_run_at: null });
    const all = fromChecks([c('no_gaps', 'FAILED'), c('is_fresh', 'EXECUTION_FAILED'), c('new_one', null), c('fine', 'PASSED')], NOW);
    expect(all.map((i) => i.title)).toEqual([expect.stringContaining('didn’t pass, on Orders'), expect.stringContaining('couldn’t run, on Orders'), '1 check has never run']);
    expect(all[0].go).toEqual({ to: 'check', asset: 'orders', check: 'no_gaps' });
  });

  it('says when every schedule is off, and only mentions some', () => {
    expect(fromSchedules([item('a', 'STOPPED'), item('b', 'STOPPED')], [item('s', 'RUNNING')], [], NOW)[0].title).toBe('All 2 schedules are off');
    expect(fromSchedules([item('a', 'STOPPED'), item('b', 'RUNNING')], [], [], NOW)[0]).toMatchObject({ level: 'idea', title: '1 schedule is off' });
    expect(fromSchedules([item('a', 'RUNNING')], [], [], NOW)).toEqual([]);
  });

  it('takes on and off from Dagster, not from the files', () => {
    const live = [{ kind: 'schedule', name: 'a', on: true, cron: '0 7 * * *', timezone: 'America/New_York' }] as unknown as Automation[];
    expect(asDagsterSays('schedule', [item('a', 'STOPPED'), item('b', 'STOPPED')], live).map((s) => [s.status, s.execution_timezone])).toEqual([['RUNNING', 'America/New_York'], ['STOPPED', undefined]]);
    expect(dagsterOff([], [])).toEqual([]);
    expect(dagsterOff([item('a', 'STOPPED')], [])[0].text).toMatch(/^Schedules on this computer/);
  });

  it('tells of an agent that fails often', () => {
    const history = { x: { runs: [1, 2, 3].map((n) => ({ run_id: `${n}`, at: NOW - n * HOUR, cost_known: true, ok: n > 1, cost: null, tokens: null, seconds: null, steps: {} })) } } as unknown as Record<string, AgentHistory>;
    const all = fromAgents([{ id: 'x', name: 'Research', reads: () => [], order: [] }], history, NOW);
    expect(all[0]).toMatchObject({ title: 'Research fails often', go: { to: 'agent', agent: 'x' } });
    expect(fromAgents([], {}, NOW)).toEqual([]);
  });

  it('tells of tables whose last try failed, and drafts not sent', () => {
    expect(fromMade({ a: { at: 1, ok: false }, b: { at: 1, ok: true } })[0].more).toEqual(['A']);
    expect(fromDrafts(['x'])[0].title).toBe('1 draft hasn’t been sent yet');
    expect(fromDrafts([])).toEqual([]);
  });

  it('puts what is wrong first', () => {
    const all = [...fromDrafts(['x']), ...fromRuns([run('a_job', 'FAILURE', 1)], NOW)];
    expect(byLevel(all).map((g) => g.level)).toEqual(['now', 'look']);
  });
});

describe('a project nothing has run in', () => {
  it('is one with steps, and no run and nothing made', () => {
    expect(neverRun(3, [], {})).toBe(true);
    expect(neverRun(0, [], {})).toBe(false);
    expect(neverRun(3, [run('a_job', 'FAILURE', 1)], {})).toBe(false);
    expect(neverRun(3, [], { orders: { at: 1, ok: true } })).toBe(false);
  });
});
