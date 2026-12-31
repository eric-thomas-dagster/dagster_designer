import { useState } from 'react';
import { Clock, Loader2 } from 'lucide-react';
import { addToSchedule, leftOutBy, whenItRuns } from '@/lib/scheduleFor';
import { stepTitle } from '@/lib/stepTitle';
import type { Project } from '@/types';

/** Says when the steps around this one run on a schedule and this one doesn't. */
export function ScheduleNote({ project, assetKey }: { project: Project; assetKey: string }) {
  const [adding, setAdding] = useState(false);
  const missing = project.is_imported || (project as any).is_dagster_plus ? null : leftOutBy(project, assetKey);
  if (!missing) return null;
  const add = async () => {
    setAdding(true);
    await addToSchedule(project.id, missing.schedule.id, assetKey);
    setAdding(false);
  };
  return (
    <div className="flex items-start gap-2 rounded border border-gray-200 px-3 py-2 text-xs text-gray-600">
      <Clock className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-gray-400" />
      <span className="min-w-0 flex-1 break-words">Not on a schedule. {stepTitle(missing.next)} runs {whenItRuns(missing.schedule)}.</span>
      <button onClick={add} disabled={adding} className="inline-flex flex-shrink-0 items-center gap-1 font-medium text-primary hover:underline disabled:opacity-60">
        {adding && <Loader2 className="h-3 w-3 animate-spin" />}Run it then too
      </button>
    </div>
  );
}
