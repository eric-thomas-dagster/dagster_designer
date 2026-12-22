import { useEffect, useState } from 'react';
import { Database, Loader2, PlayCircle, Sparkles } from 'lucide-react';
import { emitMenuAction } from '@/services/tauri';
import { useProjectStore } from '@/hooks/useProject';
import { startTour } from './TourHost';

interface EmptyProjectGuideProps {
  /** True while the project has no assets at all (not just none matching a filter). */
  empty: boolean;
  onAddData: () => void;
}

/**
 * First steps for a project with nothing in it yet, shown on the empty canvas. A blank dotted grid tells someone new to
 * Dagster nothing about where to start; this names the three ways in. It waits a moment before appearing so it never
 * flashes while a project is still loading.
 */
export function EmptyProjectGuide({ empty, onAddData }: EmptyProjectGuideProps) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!empty) {
      setShow(false);
      return;
    }
    const t = window.setTimeout(() => setShow(true), 1200);
    return () => window.clearTimeout(t);
  }, [empty]);
  // A new project (a starter especially) still installing its packages or reading its pipeline isn't empty yet: that
  // can take a few minutes the first time, and "Your project is empty" read as if the starter had failed.
  const settingUp = useProjectStore(
    (st) => st.dependencyInstallStatus === 'installing' || st.assetGenerationStatus === 'generating',
  );
  if (!show) return null;

  if (settingUp) {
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

  const step = 'flex items-start gap-3 w-full text-left rounded-lg border border-gray-200 bg-white px-3 py-2.5 hover:border-indigo-300 hover:bg-indigo-50/40 transition';
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
      <div className="pointer-events-auto w-[min(26rem,90%)] rounded-xl border border-gray-200 bg-white/95 shadow-lg p-5" role="region" aria-label="Get started">
        <h2 className="text-base font-semibold text-gray-900">Your project is empty</h2>
        <p className="mt-1 text-sm text-gray-600">Start with your data. Each step shows up here as a box, and lines show where data flows.</p>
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
