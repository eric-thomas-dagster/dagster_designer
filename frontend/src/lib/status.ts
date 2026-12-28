// Real Dagster+ check-history events use "failed"/"succeeded"/"skipped"
// (not the shorter "fail"/"pass" narrow string-equality checks scattered
// across this codebase were originally written against locally) --
// classifying a status through one shared function instead of matching
// per call site avoids silently falling through to an "unknown" default
// for values a call site's author didn't happen to test against.
export type StatusBucket = 'success' | 'failure' | 'warning' | 'skipped' | 'unknown';

export function classifyStatus(status: string | null | undefined): StatusBucket {
  const s = (status || '').toLowerCase();
  if (s === 'pass' || s === 'success' || s === 'succeeded' || s === 'ok') return 'success';
  if (s === 'fail' || s === 'failed' || s === 'failure' || s === 'error' || s === 'runtime error' || s === 'execution_failed') return 'failure';
  if (s === 'warn' || s === 'warning') return 'warning';
  if (s === 'skip' || s === 'skipped') return 'skipped';
  return 'unknown';
}

/** How a check's last runs went. One that was skipped neither passed nor didn't. */
export function passedOf(runs: StatusBucket[]): string {
  const ran = runs.filter((c) => c !== 'skipped').length;
  return ran ? `${runs.filter((c) => c === 'success').length} of ${ran} passed` : `Skipped ${runs.length} ${runs.length === 1 ? 'time' : 'times'}`;
}

/** What came of a check, in words. A check that ran and didn't pass is not one that couldn't run at all. */
export function checkWord(status: string | null | undefined): string {
  const s = (status || '').toLowerCase();
  if (s === 'error' || s === 'runtime error' || s === 'execution_failed') return "Couldn't run";
  if (s === 'in_progress' || s === 'planned' || s === 'started') return 'Running';
  const c = classifyStatus(s);
  return c === 'success' ? 'Passed' : c === 'failure' ? "Didn't pass" : c === 'warning' ? 'Warning' : c === 'skipped' ? 'Skipped' : s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Not run yet';
}

export interface CheckResult { status: string; value?: number | null; expected_min?: number | null; expected_max?: number | null }

/** The number it measured is outside what was expected. */
export const outOfRange = (e: CheckResult): boolean =>
  e.value != null && e.expected_min != null && e.expected_max != null && (e.value < e.expected_min || e.value > e.expected_max);

/** The one word for a result on a monitor's page, and whether somebody should look at it. A check still running has no result yet. */
export function resultOf(e: CheckResult): { word: string; look: boolean } {
  const c = classifyStatus(e.status);
  if (c === 'success' && outOfRange(e)) return { word: 'Unusual number', look: true };
  return { word: checkWord(e.status), look: c === 'failure' || c === 'warning' };
}

export function statusTextClass(status: string | null | undefined): string {
  const c = classifyStatus(status);
  if (c === 'success') return 'text-emerald-700';
  if (c === 'failure') return 'text-rose-700';
  if (c === 'warning') return 'text-amber-700';
  if (c === 'skipped') return 'text-gray-500';
  return 'text-gray-800';
}

/** Whether something is as up to date as its late-data rule asks. */
export const freshnessWord = (status: string): string => ({ HEALTHY: 'On time', WARNING: 'Getting late', DEGRADED: 'Late' }[status] ?? 'Not known yet');
