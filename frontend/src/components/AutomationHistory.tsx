import { useState } from 'react';
import { keepPreviousData, useQueries } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { pastRows, type PastRow } from '@/lib/automationHistory';
import { friendlyError } from '@/lib/friendlyError';
import { openRun } from '@/lib/runLink';
import { scheduleName, statusWord } from '@/lib/runName';
import { statusTextClass } from '@/lib/status';
import { automationsApi, type Automation } from '@/services/api';

const time = (at: number) => new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });
const DOT: Record<PastRow['tone'], string> = { good: 'bg-emerald-600', bad: 'bg-red-600', busy: 'bg-blue-600', quiet: 'bg-gray-300' };

/** Every time these went off, what each started and how it went. */
export function AutomationHistory({ projectId, automations }: { projectId: string; automations: Automation[] }) {
  const { simple } = useSimpleMode();
  const [every, setEvery] = useState(false);
  const asked = useQueries({ queries: automations.map((a) => ({
    queryKey: ['automation-past', projectId, a.kind, a.code_location, a.name, every], queryFn: () => automationsApi.past(projectId, a, every), placeholderData: keepPreviousData, refetchInterval: 15_000, retry: false })) });
  const failed = asked.find((q) => q.isError && !q.data);
  const answers = asked.flatMap((q, i) => (q.data ? [{ name: automations[i].name, ...q.data }] : []));
  const rows = pastRows(answers);
  const looks = answers.filter((a) => a.looked);
  return (
    <section aria-label="History" className="mt-3 rounded-md border border-gray-200 bg-white text-xs">
      {failed && <p role="alert" className="px-3 py-2 text-red-700">{friendlyError((failed.error as any)?.response?.data?.detail ?? String(failed.error)).summary}</p>}
      {looks.map((a) => (
        <p key={a.name} className="border-b border-gray-100 px-3 py-2 text-gray-600">
          {automations.length > 1 && `${scheduleName(a.name)}: `}Last looked and found nothing new at {time(a.looked!.at)}.{a.looked!.why && ` ${a.looked!.why}`}
        </p>
      ))}
      {looks.length > 0 && (
        <label className="flex cursor-pointer items-center gap-2 border-b border-gray-100 px-3 py-2 text-gray-700">
          <input type="checkbox" checked={every} onChange={(e) => setEvery(e.target.checked)} /> Also list the times it found nothing
        </label>
      )}
      {asked.some((q) => q.isPending) ? <p role="status" className="flex items-center gap-2 px-3 py-2 text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Getting its history…</p>
        : !rows.length && !failed && <p className="px-3 py-2 text-gray-500">{looks.length ? "It hasn't started anything yet." : "It hasn't gone off yet."}</p>}
      {rows.length > 0 && (
        <ul className="max-h-72 divide-y divide-gray-100 overflow-auto">
          {rows.map((r) => (
            <li key={`${r.name}:${r.at}`} className="flex items-start gap-3 px-3 py-2">
              <span className={`mt-1 h-2 w-2 flex-shrink-0 rounded-full ${DOT[r.tone]}`} aria-hidden />
              <span className="w-44 flex-shrink-0 text-gray-600">{time(r.at)}</span>
              {automations.length > 1 && <span className="w-40 flex-shrink-0 truncate text-gray-600" title={r.name}>{scheduleName(r.name)}</span>}
              <span className="min-w-0 flex-1">
                <span className="text-gray-900">{r.says}</span>
                {r.why && <span className="block whitespace-pre-wrap break-words text-gray-600">{r.why}</span>}
              </span>
              <span className="flex flex-wrap justify-end gap-x-3">
                {r.runs.slice(0, 5).map((run) => (
                  <button key={run.id} type="button" onClick={() => openRun(run.id)} title="Open this run" className={`underline ${statusTextClass(run.status)}`}>{statusWord(run.status, simple)}</button>
                ))}
                {r.runs.length > 5 && <span className="text-gray-500">and {r.runs.length - 5} more</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
