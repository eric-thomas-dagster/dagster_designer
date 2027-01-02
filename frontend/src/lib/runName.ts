// What to call a run. Dagster names every "run these assets" run `__ASSET_JOB`, which says nothing, so name those by
// what they made.
import { readable } from './agentFlow';
import { resultName } from './runResult';

export interface NamedRun {
  job_name?: string | null;
  pipeline_name?: string | null;
  /** The first few assets the run was asked to make, and how many in all. */
  assets?: string[] | null;
  asset_count?: number | null;
  /** The part it was for: a day, usually. */
  partition?: string | null;
}

/** What a run was for, in words: "Dec 23" for a day, and anything else as it is. */
export function runFor(partition: string | null | undefined): string {
  return (partition ?? '').replace(/\b(\d{4})-(\d\d)-(\d\d)\b(?!-|:|T)/g, (all, y, m, d) => {
    const day = new Date(+y, +m - 1, +d);
    if (day.getMonth() !== +m - 1) return all;
    return day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(+y !== new Date().getFullYear() && { year: 'numeric' }) });
  });
}

export function isGeneratedJobName(name: string | null | undefined): boolean {
  return /^__/.test(name ?? '');
}

/** A schedule in words. One that got its times written into its name, "shop_schedule_0_7_x_x_1", loses them: they are shown next to it. */
export const scheduleName = (name: string): string => {
  const own = approvalPart(name);
  return own ? approvalWords(own) : readable(name.replace(/(_schedule)(_[\dx]+){5,}$/, '$1'));
};

/** An agent that waits for a yes brings its own job and trigger, to look for what waits and to carry on after the answer. */
export function approvalPart(name: string): { agent: string; does: 'look' | 'carry on' } | null {
  const m = /^(.+)_(pending_approvals|approval_resume)(_job|_sensor)?$/.exec(name);
  return m && { agent: readable(m[1]), does: m[2] === 'approval_resume' ? 'carry on' : 'look' };
}
const approvalWords = (p: { agent: string; does: 'look' | 'carry on' }) => (p.does === 'look' ? `${p.agent}: is anything waiting for you?` : `${p.agent}, after your answer`);

/** The agent a run belongs to that Dagster started to look after its approvals, and what that run does. */
export function approvalRun(run: NamedRun): { agent: string; does: 'look' | 'carry on' } | null {
  const job = run.job_name || run.pipeline_name || '';
  return job.endsWith('_job') ? approvalPart(job) : null;
}

export function runName(run: NamedRun): string {
  const job = run.job_name || run.pipeline_name || '';
  const approval = approvalRun(run);
  if (approval) return approvalWords(approval);
  if (/_schedule(_[\dx]+){0,}_job$/.test(job)) return scheduleName(job.replace(/_job$/, ''));
  if (job && !isGeneratedJobName(job)) return scheduleName(job.replace(/(?<=.)_job$/, '')); // as its own page calls it
  const keys = run.assets ?? [];
  const total = Math.max(run.asset_count ?? 0, keys.length);
  if (total === 0) return job ? 'Selected steps' : 'Run';
  const names = keys.map(resultName);
  if (total === 1) return names[0];
  if (total === 2 && names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${(total - 1).toLocaleString()} more`;
}

const STATUS_WORDS: Record<string, string> = {
  SUCCESS: 'Worked', FAILURE: 'Failed', STARTED: 'Running', QUEUED: 'Waiting', STARTING: 'Starting', CANCELED: 'Canceled',
};

/** Plain word for a run status, for the filter buttons and badges in Simple mode. */
export function statusWord(status: string, simple: boolean): string {
  return (simple && STATUS_WORDS[status.toUpperCase()]) || status.toLowerCase();
}
