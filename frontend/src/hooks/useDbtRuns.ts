import { useCallback, useState } from 'react';
import { projectsApi } from '@/services/api';
import { notify } from '@/components/Notifications';
import { useProjectStore } from '@/hooks/useProject';
import { materializeFailure } from '@/lib/materializeError';
import { runLive } from '@/lib/liveRun';
import { runsAlone } from '@/lib/dbtPage';

type Model = Awaited<ReturnType<typeof projectsApi.listDbtModels>>['models'][number];
export interface DbtOutput { uids: string[]; stdout: string; stderr: string; success: boolean }

/**
 * Runs dbt models. As Dagster assets wherever they are: then the run is in Runs, with its history and alerts. Only a dbt project
 * that isn't on the map yet is run with dbt alone.
 */
export function useDbtRuns(dbtPath: string | undefined, after: () => void) {
  const { currentProject } = useProjectStore();
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [output, setOutput] = useState<DbtOutput | null>(null);

  const run = useCallback(async (models: Model[], what?: string) => {
    if (!currentProject || !dbtPath) return;
    const these = models.filter(runsAlone);
    const name = what ?? (these.length === 1 ? these[0].name : `${these.length} models`);
    if (!these.length) { notify.info('There is nothing to run by itself here: these are part of the models that read them.'); return; }
    const nodes = new Map((currentProject.graph?.nodes ?? []).map((n: any) => [n.data?.asset_key, n.data]));
    if ((currentProject as any).is_dagster_plus) {
      const key = these[0].asset_key;
      if (these.length === 1 && key) await runLive(currentProject as any, { ...nodes.get(key), asset_key: key }, { done: after });
      return;
    }
    const uids = these.map((m) => m.unique_id);
    const keys = these.flatMap((m) => (m.asset_key ? [m.asset_key] : []));
    if (keys.some((k) => nodes.get(k)?.is_partitioned)) { notify.info('These are built in parts. Run them from the map, where you can pick the part.'); return; }
    setRunning((now) => new Set([...now, ...uids])); setOutput(null);
    try {
      if (keys.length) {
        const r = await projectsApi.materialize(currentProject.id, keys);
        if (r.success) notify.success(`Done: ${name} ran.`);
        else { const { excerpt, details } = materializeFailure(r); notify.problem(excerpt, { title: `${name} didn’t finish`, details }); }
      } else {
        const r = await projectsApi.runDbtModel(currentProject.id, { dbt_relative_path: dbtPath, select: these.map((m) => m.name).join(' ') });
        setOutput({ uids, ...r });
        if (r.success) notify.success(`Done: ${name} ran with dbt, in ${(r.duration_ms / 1000).toFixed(1)}s.`);
        else { const { excerpt, details } = materializeFailure(r); notify.problem(excerpt, { title: `${name} didn’t finish`, details }); }
      }
    } catch (e) {
      notify.problem(e, { title: `${name} didn’t start` });
    } finally {
      setRunning((now) => new Set([...now].filter((u) => !uids.includes(u))));
      after();
    }
  }, [currentProject, dbtPath, after]);
  return { run, running, output };
}
