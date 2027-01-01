import { useEffect, useState } from 'react';
import { Database, Loader2, PlayCircle, Sparkles, Zap } from 'lucide-react';
import { emitMenuAction } from '@/services/tauri';
import { useProjectStore } from '@/hooks/useProject';
import { ProjectJobs, useProjectJobs } from './ProjectJobs';
import { useAiBarState } from '@/lib/aiBarState';
import { startTour } from './TourHost';

interface EmptyProjectGuideProps {
  /** True while the project has no assets at all (not just none matching a filter). */
  empty: boolean;
  /** A project brought in from elsewhere: nothing shows yet, but it isn't empty. */
  imported?: boolean;
  onAddData: () => void;
}

/**
 * First steps for a project with nothing in it yet, shown on the empty canvas. A blank dotted grid tells someone new to
 * Dagster nothing about where to start; this names the three ways in. It waits a moment before appearing so it never
 * flashes while a project is still loading.
 */
export function EmptyProjectGuide({ empty, imported = false, onAddData }: EmptyProjectGuideProps) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!empty) {
      setShow(false);
      return;
    }
    const t = window.setTimeout(() => setShow(true), 1200);
    return () => window.clearTimeout(t);
  }, [empty]);
  // An imported project still installing its packages or reading its pipeline isn't empty, it just isn't readable yet.
  // A brand-new one really is empty, so offer its first steps at once: choosing them doesn't need the install to finish.
  const settingUp = useProjectStore(
    (st) => st.dependencyInstallStatus === 'installing' || st.assetGenerationStatus === 'generating',
  );
  const doing = useAiBarState((s) => s.doing);
  const project = useProjectStore((s) => s.currentProject);
  // Work that saves no table or file has no box on the map, but it is there. An older project can be hundreds of such jobs.
  const { jobs, known } = useProjectJobs(project, empty && !settingUp);
  if (doing === 'plan') return null;
  if (empty && doing === 'planning') {
    return (
      <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
        <div className="w-[min(26rem,90%)] rounded-xl border border-gray-200 bg-white/95 shadow-lg p-5" role="status">
          <h2 className="flex items-center gap-2 text-base font-semibold text-gray-900">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
            Working out a plan
          </h2>
          <p className="mt-1 text-sm text-gray-600">
            This usually takes less than a minute. You’ll see each step first, and nothing is added until you say so.
          </p>
        </div>
      </div>
    );
  }
  if (!show) return null;

  if (settingUp && imported) {
    return (
      <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
        <div className="pointer-events-auto w-[min(26rem,90%)] rounded-xl border border-gray-200 bg-white/95 shadow-lg p-5" role="status">
          <h2 className="flex items-center gap-2 text-base font-semibold text-gray-900">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
            Setting up your project
          </h2>
          <p className="mt-1 text-sm text-gray-600">
            Installing what it needs and reading its steps. The first time this can take a few minutes; the boxes
            appear here on their own when it's ready.
          </p>
        </div>
      </div>
    );
  }

  if (imported && !known) return null;
  const deployed = !!project?.is_dagster_plus;
  if (deployed && !jobs.length) return null;
  const goToJobs = () => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'primitives' }));
  const button = 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50';
  if (jobs.length || imported) {
    return (
      <div className="absolute inset-0 z-10 flex items-center justify-center p-4 pl-16 pb-36 pointer-events-none">
        <div className={`pointer-events-auto flex max-h-full flex-col rounded-xl border border-gray-200 bg-white/95 p-5 shadow-lg ${jobs.length ? 'w-full max-w-5xl' : 'w-[min(28rem,90%)]'}`} role="region" aria-label="What this project runs">
          <h2 className="text-base font-semibold text-gray-900">{jobs.length ? `This project runs ${jobs.length === 1 ? 'a job' : `${jobs.length.toLocaleString()} jobs`}` : 'No tables or files here yet'}</h2>
          <p className="mt-1 text-sm text-gray-600">{jobs.length
            ? `${jobs.length === 1 ? 'It has' : 'They have'} tasks that do work, but no assets: tables or files that Dagster keeps track of. Assets show up here as boxes. ${jobs.length > 3 ? 'Click a job to see its tasks.' : 'Click a task to read more.'}`
            : 'The map shows what saves a table or a file. Jobs that only do work are in Schedules & triggers.'}</p>
          <div className={`mt-4 flex min-h-0 flex-col ${jobs.length > 3 ? 'flex-1' : 'overflow-y-auto'}`}>
            {jobs.length > 0 && <ProjectJobs project={project!} jobs={jobs} />}
          </div>
          <div className="mt-4 flex gap-2">
            <button type="button" className={button} onClick={goToJobs}><Zap className="h-3.5 w-3.5" aria-hidden /> Open Schedules & triggers</button>
            {!deployed && <button type="button" className={button} onClick={onAddData}><Database className="h-3.5 w-3.5" aria-hidden /> Add data</button>}
          </div>
        </div>
      </div>
    );
  }

  const step = 'flex items-start gap-3 w-full text-left rounded-lg border border-gray-200 bg-white px-3 py-2.5 hover:border-indigo-300 hover:bg-indigo-50/40 transition';
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
      <div className="pointer-events-auto w-[min(26rem,90%)] rounded-xl border border-gray-200 bg-white/95 shadow-lg p-5" role="region" aria-label="Get started">
        <h2 className="text-base font-semibold text-gray-900">Your project is empty</h2>
        <p className="mt-1 text-sm text-gray-600">Start with your data. Each step shows up here as a box, and lines show where data flows.</p>
        {settingUp && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-gray-500" role="status">
            <Loader2 className="w-3 h-3 animate-spin text-indigo-600" />
            Setup is finishing in the background. You can start now.
          </p>
        )}
        <div className="mt-4 space-y-2">
          <button type="button" className={step} onClick={onAddData}>
            <Database className="w-5 h-5 mt-0.5 text-indigo-600 shrink-0" />
            <span>
              <span className="block text-sm font-medium text-gray-900">Add data</span>
              <span className="block text-xs text-gray-500">A spreadsheet, a CSV, a database, or an app like Salesforce.</span>
            </span>
          </button>
          <button type="button" className={step} onClick={() => emitMenuAction('ai:focus')}>
            <Sparkles className="w-5 h-5 mt-0.5 text-indigo-600 shrink-0" />
            <span>
              <span className="block text-sm font-medium text-gray-900">Describe what you want</span>
              <span className="block text-xs text-gray-500">Tell Dagster AI in plain words, like "total sales by region every morning".</span>
            </span>
          </button>
          <button type="button" className={step} onClick={startTour}>
            <PlayCircle className="w-5 h-5 mt-0.5 text-indigo-600 shrink-0" />
            <span>
              <span className="block text-sm font-medium text-gray-900">Take the tour</span>
              <span className="block text-xs text-gray-500">A two-minute narrated walk through Designer.</span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
