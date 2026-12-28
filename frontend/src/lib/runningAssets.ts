// Which assets are running, started from anywhere in Designer. Kept outside the graph on purpose: the graph is rebuilt on
// every project refresh, which used to wipe the spinner halfway through a run and make the play button clickable again.
import { create } from 'zustand';

/** Every asset of the project ("Run all"). */
const ALL = '*';

const useRunning = create<{ counts: Record<string, number> }>(() => ({ counts: {} }));

const idFor = (projectId: string, key: string) => `${projectId}:${key.replace(/^\++|\++$/g, '')}`;

function change(ids: string[], by: 1 | -1) {
  const counts = { ...useRunning.getState().counts };
  for (const id of ids) {
    const n = (counts[id] ?? 0) + by;
    if (n > 0) counts[id] = n;
    else delete counts[id];
  }
  useRunning.setState({ counts });
}

/** Mark assets as running until the returned function is called. No keys = the whole project. */
export function trackRun(projectId: string, assetKeys?: string[]): () => void {
  const ids = Array.from(new Set((assetKeys?.length ? assetKeys : [ALL]).map((k) => idFor(projectId, k))));
  let done = false;
  change(ids, 1);
  return () => {
    if (done) return;
    done = true;
    change(ids, -1);
  };
}

export function isRunning(projectId: string, assetKey: string): boolean {
  const { counts } = useRunning.getState();
  return !!counts[idFor(projectId, assetKey)] || !!counts[idFor(projectId, ALL)];
}

/** Claim an asset for a run, at the click and before anything slow. Null when it's already running: a second click must
 *  not start a second run. */
export function startRun(projectId: string, assetKey: string): (() => void) | null {
  return isRunning(projectId, assetKey) ? null : trackRun(projectId, [assetKey]);
}

/** Whether any of these is running. Others may run meanwhile: a project can do several runs at once. */
export function useAnyRunning(projectId: string | undefined, assetKeys: string[]): boolean {
  return useRunning((s) => !!projectId && (!!s.counts[idFor(projectId, ALL)] || assetKeys.some((k) => !!s.counts[idFor(projectId, k)])));
}

export function useIsRunning(projectId: string | undefined, assetKey: string): boolean {
  return useRunning((s) => !!projectId && (!!s.counts[idFor(projectId, assetKey)] || !!s.counts[idFor(projectId, ALL)]));
}
