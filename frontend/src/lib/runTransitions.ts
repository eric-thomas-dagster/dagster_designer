import { runName } from './runName';
import type { RunNotifications } from './runNotificationsPref';

const TERMINAL = new Set(['SUCCESS', 'FAILURE', 'CANCELED']);

export interface WatchedRun {
  run_id: string;
  status: string;
  job_name?: string | null;
  pipeline_name?: string | null;
  assets?: string[] | null;
  asset_count?: number | null;
  /** Seconds since 1970. */
  end_time?: number | null;
}

export interface FinishedRun {
  runId: string;
  label: string;
  status: 'SUCCESS' | 'FAILURE' | 'CANCELED';
}

/**
 * Compares a fresh list of runs with the statuses seen last time. `seen` is updated in place. Returns the runs that moved from
 * not-finished to finished since then, and runs that came and went between two looks (a check often takes three seconds): those
 * ended after `since`, the moment (in ms) we began watching. Older runs are only recorded, so opening the app announces nothing.
 */
export function detectFinishedRuns(seen: Map<string, string>, runs: WatchedRun[], since = Infinity): FinishedRun[] {
  const finished: FinishedRun[] = [];
  for (const run of runs) {
    const status = run.status.toUpperCase();
    const prev = seen.get(run.run_id);
    seen.set(run.run_id, status);
    if (!TERMINAL.has(status) || (prev !== undefined && TERMINAL.has(prev))) continue;
    if (prev === undefined && !(run.end_time && run.end_time * 1000 >= since)) continue;
    finished.push({
      runId: run.run_id,
      label: runName(run),
      status: status as FinishedRun['status'],
    });
  }
  return finished;
}

const TITLES: Record<FinishedRun['status'], string> = { SUCCESS: 'Run succeeded', FAILURE: 'Run failed', CANCELED: 'Run canceled' };

/** Native notification text. Names the project, since a notification from a background app has no other context. */
export function describeFinishedRun(run: FinishedRun, projectName?: string): { title: string; body: string } {
  return { title: TITLES[run.status], body: projectName ? `${run.label} · ${projectName}` : run.label };
}

export interface CheckResult {
  asset: string;
  check: string;
  /** 'fail' and 'warn' ran and didn't pass; 'error' couldn't run. */
  result: 'fail' | 'warn' | 'error';
  text?: string | null;
}

const inWords = (c: CheckResult) => `${c.asset.split('/').pop()}: ${c.text || c.check.replace(/_/g, ' ')}`;

/**
 * Notification text for the checks of a run. A check that ran and didn't pass isn't a failed run, so it says "didn't pass"; one
 * that couldn't run says so. Null when every check passed.
 */
export function describeChecks(all: CheckResult[], projectName?: string): { title: string; body: string } | null {
  // An agent that waits for a yes or no is said on its own; nothing went wrong.
  const checks = all.filter((c) => c.check !== 'pending_approvals');
  if (!checks.length) return null;
  const found = checks.filter((c) => c.result !== 'error');
  const shown = found.length ? found : checks;
  const what = found.length ? "didn't pass" : "couldn't run";
  const title = shown.length === 1 ? `A check ${what}` : `${shown.length} checks ${what}`;
  const lines = shown.slice(0, 3).map(inWords);
  if (shown.length > 3) lines.push(`and ${shown.length - 3} more`);
  if (found.length && found.length < checks.length) {
    const broken = checks.length - found.length;
    lines.push(`${broken} more couldn't run`);
  }
  if (projectName) lines.push(projectName);
  return { title, body: lines.join('\n') };
}

/** Whether this end of a run pops a desktop notification. A check that didn't pass counts as something wrong. */
export function worthAnAlert(status: string, checks: CheckResult[], pref: RunNotifications): boolean {
  return pref === 'all' || (pref === 'failures' && (status === 'FAILURE' || checks.length > 0));
}
