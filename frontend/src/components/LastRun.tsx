import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ago } from '@/lib/catalog';
import { openRun } from '@/lib/runLink';
import { runsApi, type Run } from '@/services/api';

const UNDERWAY = ['QUEUED', 'NOT_STARTED', 'STARTING', 'STARTED', 'CANCELING'];

/** The newest run of each pipeline, by its name. `started`: say that one was just asked for, which takes a moment to show up. */
export function useLastRuns(projectId: string | undefined, on: boolean) {
  const [asked, setAsked] = useState<Record<string, number>>({});
  const waits = (runs: Run[]) => Object.entries(asked).filter(([job, at]) => Date.now() / 1000 - at < 120 && !runs.some((r) => r.job_name === job && (r.start_time === null || r.start_time >= at))).map(([job]) => job);
  const { data, refetch } = useQuery({
    queryKey: ['last-runs', projectId], enabled: on && !!projectId, staleTime: 15_000, retry: false, queryFn: async () => (await runsApi.query(projectId!, { limit: 100 })).runs,
    refetchInterval: (q) => (q.state.data && (waits(q.state.data).length || q.state.data.some((r) => UNDERWAY.includes(r.status))) ? 4_000 : false),
  });
  useEffect(() => { if (Object.keys(asked).length) void refetch(); }, [asked, refetch]);
  const last = useMemo(() => {
    const out = new Map<string, Run>();
    for (const r of data ?? []) if (r.job_name && !out.has(r.job_name)) out.set(r.job_name, r);
    return out;
  }, [data]);
  const waiting = waits(data ?? []);
  return { last, isStarting: (job: string) => waiting.includes(job), started: (job: string) => setAsked((a) => ({ ...a, [job]: Date.now() / 1000 - 2 })) };
}

/** How it went the last time, and a way to that run. */
export function LastRun({ run, starting }: { run?: Run; starting?: boolean }) {
  if (starting) return <span role="status" className="text-xs text-blue-700">Starting…</span>;
  if (!run) return null;
  const at = run.end_time ?? run.start_time;
  const [says, tone] = UNDERWAY.includes(run.status) ? ['Running now', 'text-blue-700'] : run.status === 'FAILURE' ? ['Failed', 'text-red-700'] : run.status === 'CANCELED' ? ['Stopped', 'text-gray-500'] : ['Ran', 'text-gray-500'];
  return (
    <button type="button" onClick={() => openRun(run.run_id)} title="See the run" className={`text-xs hover:underline ${tone}`}>
      {says}{says !== 'Running now' && at ? ` ${ago(at)}` : ''}
    </button>
  );
}
