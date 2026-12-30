import { describe, expect, it } from 'vitest';
import { describeApproval, describeChecks, describeFinishedRun, detectFinishedRuns, worthAnAlert } from './runTransitions';

const run = (id: string, status: string, job: string | null = 'daily') => ({ run_id: id, status, job_name: job });

describe('detectFinishedRuns', () => {
  it('only records runs it has not seen, so old runs are never announced', () => {
    const seen = new Map<string, string>();
    expect(detectFinishedRuns(seen, [run('a', 'SUCCESS'), run('b', 'FAILURE')])).toEqual([]);
    expect(seen.get('a')).toBe('SUCCESS');
  });
  it('announces a run that finishes after being seen running', () => {
    const seen = new Map<string, string>();
    detectFinishedRuns(seen, [run('a', 'STARTED')]);
    expect(detectFinishedRuns(seen, [run('a', 'FAILURE')])).toEqual([{ runId: 'a', label: 'daily', status: 'FAILURE' }]);
  });
  it('announces each run once', () => {
    const seen = new Map<string, string>();
    detectFinishedRuns(seen, [run('a', 'QUEUED')]);
    detectFinishedRuns(seen, [run('a', 'SUCCESS')]);
    expect(detectFinishedRuns(seen, [run('a', 'SUCCESS')])).toEqual([]);
  });
  it('ignores moves between unfinished states and is case-insensitive', () => {
    const seen = new Map<string, string>();
    detectFinishedRuns(seen, [run('a', 'queued')]);
    expect(detectFinishedRuns(seen, [run('a', 'started')])).toEqual([]);
    expect(detectFinishedRuns(seen, [run('a', 'success')])).toHaveLength(1);
  });
  it('falls back to the pipeline name, then a generic label', () => {
    const seen = new Map<string, string>();
    detectFinishedRuns(seen, [{ run_id: 'a', status: 'STARTED', pipeline_name: 'p' }, { run_id: 'b', status: 'STARTED' }]);
    const out = detectFinishedRuns(seen, [{ run_id: 'a', status: 'SUCCESS', pipeline_name: 'p' }, { run_id: 'b', status: 'CANCELED' }]);
    expect(out.map((r) => r.label)).toEqual(['p', 'Run']);
  });
});

describe('describeFinishedRun', () => {
  it('names the project when given', () => {
    expect(describeFinishedRun({ runId: 'a', label: 'daily', status: 'FAILURE' }, 'Prod')).toEqual({ title: 'Run failed', body: 'daily · Prod' });
    expect(describeFinishedRun({ runId: 'a', label: 'daily', status: 'SUCCESS' }).body).toBe('daily');
  });
});

describe('runs that finish between two looks', () => {
  const since = 1_000_000;
  const ended = (id: string, end_time: number) => ({ ...run(id, 'SUCCESS'), end_time });
  it('announces one that ended after watching began, once', () => {
    const seen = new Map<string, string>();
    expect(detectFinishedRuns(seen, [ended('new', 1001), ended('old', 999)], since).map((r) => r.runId)).toEqual(['new']);
    expect(detectFinishedRuns(seen, [ended('new', 1001), ended('old', 999)], since)).toEqual([]);
  });
});

describe('describeChecks', () => {
  const c = (check: string, result: 'fail' | 'warn' | 'error' = 'fail', text?: string) => ({ asset: 'shop_db/sales/orders', check, result, text });
  it('says nothing when all passed', () => expect(describeChecks([])).toBeNull());
  it('does not call waiting for a yes a check that did not pass', () => expect(describeChecks([c('pending_approvals', 'warn')])).toBeNull());
  it('says a check did not pass, not that it failed to run', () => {
    expect(describeChecks([c('x', 'fail', 'amount is never negative')])).toEqual({ title: "A check didn't pass", body: 'orders: amount is never negative' });
    expect(describeChecks([c('nothing_blank', 'error')])).toEqual({ title: "A check couldn't run", body: 'orders: nothing blank' });
  });
  it('keeps the two apart, shortens long lists and names the project', () => {
    const out = describeChecks([c('a'), c('b'), c('d', 'warn'), c('e'), c('f', 'error')], 'Shop')!;
    expect(out.title).toBe("4 checks didn't pass");
    expect(out.body.split('\n')).toEqual(['orders: a', 'orders: b', 'orders: d', 'and 1 more', "1 more couldn't run", 'Shop']);
  });
});

it('worthAnAlert: a check that did not pass counts, though its run worked', () => {
  const check = [{ asset: 'a', check: 'b', result: 'fail' as const }];
  expect(worthAnAlert('SUCCESS', check, 'failures')).toBe(true);
  expect(worthAnAlert('SUCCESS', [], 'failures')).toBe(false);
  expect(worthAnAlert('FAILURE', [], 'failures')).toBe(true);
  expect(worthAnAlert('SUCCESS', [], 'all')).toBe(true);
  expect(worthAnAlert('FAILURE', check, 'off')).toBe(false);
});

describe('describeApproval', () => {
  const at = (s: number) => new Date(s * 1000).toISOString();
  const ran = (job: string, assets: string[] = []) => ({ run_id: 'a', status: 'SUCCESS', job_name: job, assets, start_time: 100, end_time: 160 });
  const asked = [{ agent: 'inbox', asked_at: at(150) }];
  it('says an agent waits, instead of that it finished', () => {
    expect(describeApproval(ran('__ASSET_JOB', ['inbox_replies']), asked)).toMatchObject({ waits: true, title: 'Inbox waits for your yes or no' });
    expect(describeApproval(ran('inbox_approval_resume_job'), asked)).toMatchObject({ waits: true });
  });
  it('is not fooled by another agent, or by a question from before', () => {
    expect(describeApproval(ran('__ASSET_JOB', ['orders']), asked)).toBeNull();
    expect(describeApproval(ran('__ASSET_JOB', ['inbox_replies']), [{ agent: 'inbox', asked_at: at(20) }])).toBeNull();
  });
  it('says it carried on, and is quiet about just looking', () => {
    expect(describeApproval(ran('inbox_approval_resume_job'), [])).toMatchObject({ waits: false, quiet: false, title: 'Inbox carried on after your answer' });
    expect(describeApproval(ran('inbox_pending_approvals_job'), asked)?.quiet).toBe(true);
  });
  it('leaves a failure alone', () => {
    expect(describeApproval({ ...ran('inbox_approval_resume_job'), status: 'FAILURE' }, asked)).toBeNull();
  });
});
