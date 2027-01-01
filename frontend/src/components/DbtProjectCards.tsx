import { useQueries } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Circle, Map as MapIcon, Plus } from 'lucide-react';
import { projectsApi } from '@/services/api';
import { howIsIt } from '@/lib/dbtPage';

type DbtProjects = Awaited<ReturnType<typeof projectsApi.listDbtProjects>>['projects'];

/** What every dbt project has, read once and shared with the page: opening another one is instant. */
export function useDbtProjects(projectId: string | undefined, projects: DbtProjects) {
  const read = useQueries({
    queries: projects.map((p) => ({ queryKey: ['dbt-models', projectId, p.relative_path], queryFn: () => projectsApi.listDbtModels(projectId!, p.relative_path), enabled: !!projectId && projects.length > 1, staleTime: 30_000 })),
  });
  return projects.map((p, i) => ({ ...p, models: read[i]?.data?.models }));
}

/** Where a dbt project lives: its folder here, or the repository it came from. */
const livesIn = (p: DbtProjects[number]) => p.remote_git_url?.replace(/^(https?:\/\/|git@)([^@/]*@)?/, '').replace(':', '/').replace(/\.git$/, '') || p.relative_path;
const SIGN = { good: [CheckCircle2, 'text-green-600'], bad: [AlertTriangle, 'text-red-600'], map: [MapIcon, 'text-blue-600'], none: [Circle, 'text-gray-400'] } as const;

/** One card for each dbt project in this Dagster project. Everything under them is about the one that is picked. */
export function DbtProjectCards({ projects, picked, onPick, onAdd }: {
  projects: ReturnType<typeof useDbtProjects>; picked: string; onPick: (relativePath: string) => void; onAdd?: () => void;
}) {
  return (
    <div className="bg-white px-8 pb-1 pt-4">
      <div className="mb-2 flex items-center gap-2 text-xs text-gray-500"><span className="font-medium text-gray-700">{projects.length} dbt projects</span> Pick one to see its models.</div>
      <div role="radiogroup" aria-label="dbt project" className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3">
        {projects.map((p) => {
          const on = p.relative_path === picked, how = p.models && howIsIt(p.models);
          const [Icon, color] = SIGN[how?.sign ?? 'none'];
          return (
            <button key={p.relative_path} type="button" role="radio" aria-checked={on} onClick={() => onPick(p.relative_path)}
              className={`min-w-0 rounded-lg border px-4 py-3 text-left transition-colors ${on ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500' : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'}`}>
              <span className="block truncate text-sm font-semibold text-gray-900">{p.name}</span>
              <span className="block truncate text-[11px] text-gray-500" title={livesIn(p)}>{livesIn(p)}</span>
              <span className="mt-2 flex items-center gap-1.5 text-xs text-gray-700"><Icon className={`h-3.5 w-3.5 flex-shrink-0 ${color}`} /> <span className="truncate">{how ? how.text : 'Reading it…'}</span></span>
            </button>
          );
        })}
        {onAdd && (
          <button type="button" onClick={onAdd} className="flex min-h-[86px] items-center justify-center gap-1.5 rounded-lg border border-dashed border-gray-300 text-xs text-gray-600 hover:bg-gray-50"><Plus className="h-3.5 w-3.5" /> Add dbt project</button>
        )}
      </div>
    </div>
  );
}
