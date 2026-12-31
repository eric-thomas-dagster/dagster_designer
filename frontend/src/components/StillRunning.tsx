import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { dagsterUIApi, type StillRunning } from '@/services/api';
import { confirmDialog, notify } from './Notifications';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Why a project that isn't on screen keeps its Dagster. */
export function whyRunning({ busy, schedules, triggers }: StillRunning): string {
  const on = [schedules.length && count(schedules.length, 'schedule'), triggers.length && count(triggers.length, 'trigger')].filter(Boolean).join(' and ');
  return [busy && 'a run is going', on && `${on} on`].filter(Boolean).join(', ');
}

/** The other projects whose Dagster still runs, each with Stop. Asking also tells the backend what is on screen, so it can stop the ones nobody needs. */
export function StillRunningNotice({ alone }: { alone?: boolean }) {
  const current = useProjectStore((s) => s.currentProject?.id);
  const projects = useProjectStore((s) => s.projects);
  const cache = useQueryClient();
  const key = ['dagster-still-running', current ?? ''];
  const { data = [] } = useQuery({
    queryKey: key,
    queryFn: () => dagsterUIApi.stillRunning(current),
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
  });
  const running = data.filter((r) => r.project_id !== current);
  if (!running.length) return null;

  const stop = async (r: StillRunning, name: string) => {
    const lost = [r.busy && 'The run that is going stops too.', (r.schedules.length || r.triggers.length) && 'Its schedules and triggers wait until you open the project again.'].filter(Boolean).join(' ');
    if (!(await confirmDialog(lost, { title: `Stop ${name}?`, confirmLabel: 'Stop it' }))) return;
    try {
      await dagsterUIApi.stop(r.project_id);
      cache.setQueryData<StillRunning[]>(key, (all) => all?.filter((x) => x.project_id !== r.project_id));
    } catch {
      notify.error(`${name} could not be stopped. Try again in a moment.`);
    }
  };
  const chips = running.map((r) => {
    const name = projects.find((p) => p.id === r.project_id)?.name ?? 'Another project';
    return (
      <span key={r.project_id} title={[...r.schedules, ...r.triggers].join('\n') || undefined} className="flex items-center gap-2 px-2.5 py-1 rounded-md border border-gray-200 bg-gray-50 text-xs text-gray-700 whitespace-nowrap">
        <span><span className="font-medium">Still running: {name}</span> <span className="text-gray-500">({whyRunning(r)})</span></span>
        <button type="button" onClick={() => void stop(r, name)} aria-label={`Stop ${name}`} className="underline hover:no-underline font-medium">Stop</button>
      </span>
    );
  });
  return alone ? <div data-notice className="flex-shrink-0 border-t border-gray-200 bg-white px-4 py-1.5 flex items-center gap-2 overflow-x-auto">{chips}</div> : <>{chips}</>;
}
