import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import { primitivesApi, runsApi } from '@/services/api';
import { jobsHere, matching, type JobHere } from '@/lib/projectJobs';
import { startsOf, type Project } from '@/lib/pipelines';
import { changeStep } from '@/lib/changeStep';
import { useAutomations } from './AutomationControls';
import { JobTasks, TasksFromDagster } from './JobTasks';

/** The jobs of a project that save no asset, and whether they have been read yet. */
export function useProjectJobs(project: (Project & { id: string }) | null, enabled: boolean): { jobs: JobHere[]; known: boolean } {
  const id = project?.id ?? '';
  const listed = useQuery({ queryKey: ['primitives', id], queryFn: () => primitivesApi.listAll(id), enabled: enabled && !!id, staleTime: 60_000 });
  const defined = useQuery({ queryKey: ['definitions', id], queryFn: () => primitivesApi.getAllDefinitions(id), enabled: enabled && !!id, staleTime: 60_000 });
  const { data: automations } = useAutomations(id, enabled && listed.isSuccess);
  const runs = useQuery({ queryKey: ['home-runs', id], queryFn: () => runsApi.query(id, { limit: 100 }), enabled: enabled && !!id, staleTime: 30_000, retry: false });
  const jobs = useMemo(() => (project && enabled ? jobsHere(project, {
    jobs: [...(defined.data?.jobs ?? []), ...(listed.data?.primitives.jobs ?? [])], schedules: [...(defined.data?.schedules ?? []), ...(listed.data?.primitives.schedules ?? [])], automations, runs: runs.data?.runs,
  }) : []), [project, enabled, defined.data, listed.data, automations, runs.data]);
  return { jobs, known: listed.isSuccess || listed.isError };
}

function Picture({ project, job }: { project: Project & { id: string }; job: JobHere }) {
  const starts = job.when ? (job.id ? startsOf(project, job.name) : [{ title: job.when, detail: '' }]) : [];
  return job.id
    ? <JobTasks steps={job.steps} starts={starts} onChange={(steps) => { void changeStep(project.id, job.id!, { steps }); }} />
    : <TasksFromDagster projectId={project.id} job={job.name} codeLocation={job.location} starts={starts} />;
}

const keyOf = (j: JobHere) => `${j.location ?? ''}::${j.name}`;
const FEW = 3; const AT_ONCE = 50;

/** A few jobs are drawn at once. With more, each is a line, and the one that is clicked is drawn. */
export function ProjectJobs({ project, jobs }: { project: Project & { id: string }; jobs: JobHere[] }) {
  const [asked, setAsked] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [most, setMost] = useState(AT_ONCE);
  const found = useMemo(() => matching(jobs, asked), [jobs, asked]);
  const failed = jobs.filter((j) => j.failed).length;
  if (jobs.length <= FEW) {
    return (
      <div className="space-y-4">
        {jobs.map((j) => (
          <section key={keyOf(j)} aria-label={j.title}>
            <h3 className="mb-1.5 text-sm font-medium text-gray-900" title={j.name}>{j.title}{j.tasks != null && <span className="ml-2 text-xs font-normal text-gray-500">{j.tasks} {j.tasks === 1 ? 'task' : 'tasks'}</span>}</h3>
            <Picture project={project} job={j} />
          </section>
        ))}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-2 flex items-center gap-3">
        <label className="relative flex-1"><Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-gray-400" aria-hidden />
          <input type="search" aria-label="Find a job" placeholder="Find a job" value={asked} onChange={(e) => { setAsked(e.target.value); setMost(AT_ONCE); }} className="w-full rounded-md border border-gray-300 py-2 pl-8 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary" /></label>
        <span role="status" className="flex-shrink-0 text-xs text-gray-500">{asked.trim() ? `${found.length} of ${jobs.length}` : failed ? <span className="text-red-700">{failed} failed last time</span> : null}</span>
      </div>
      <ul className="min-h-0 flex-1 divide-y divide-gray-100 overflow-y-auto rounded-md border border-gray-200 bg-white">
        {found.slice(0, most).map((j) => (
          <li key={keyOf(j)}>
            <button type="button" aria-expanded={open === keyOf(j)} title={j.about || j.name} onClick={() => setOpen(open === keyOf(j) ? null : keyOf(j))} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-gray-50">
              <ChevronRight className={`h-4 w-4 flex-shrink-0 text-gray-400 transition-transform ${open === keyOf(j) ? 'rotate-90' : ''}`} aria-hidden />
              <span className="min-w-0 flex-1 truncate text-gray-900">{j.title}{j.location && <span className="ml-2 text-xs text-gray-500">{j.location}</span>}</span>
              {j.failed && <span className="flex-shrink-0 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">Failed last time</span>}
              <span className="w-56 flex-shrink-0 truncate text-right text-xs text-gray-500">{j.when || 'Started by hand'}</span>
            </button>
            {open === keyOf(j) && <div className="space-y-2 px-3 pb-3">{j.about && <p className="text-xs text-gray-600">{j.about}</p>}<Picture project={project} job={j} /></div>}
          </li>
        ))}
        {!found.length && <li className="px-3 py-6 text-center text-sm text-gray-500">No job like that.</li>}
        {found.length > most && <li className="px-3 py-2 text-center"><button type="button" onClick={() => setMost(most + 100)} className="text-xs text-primary hover:underline">Show more, {found.length - most} left</button></li>}
      </ul>
    </div>
  );
}
