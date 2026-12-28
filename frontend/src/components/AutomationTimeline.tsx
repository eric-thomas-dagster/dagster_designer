import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { openRun } from '@/lib/runLink';
import { scheduleName } from '@/lib/runName';
import { PARTS, timeline, type Mark, type Tone } from '@/lib/timeline';
import { automationsApi, type Automation } from '@/services/api';

const HOUR = 3600;
const REACH = { day: 24 * HOUR, week: 7 * 24 * HOUR } as const;
const LOOK: Record<Tone, string> = {
  good: 'bg-emerald-600', bad: 'bg-red-600', busy: 'bg-blue-600', quiet: 'bg-gray-300',
  next: 'border border-primary bg-primary/20', off: 'border border-dashed border-gray-300 bg-white',
};
const LEGEND: Array<[Tone, string]> = [['good', 'Its runs went well'], ['bad', 'Something failed'], ['busy', 'Still running'], ['quiet', 'Started nothing'], ['next', 'Coming up'], ['off', 'Would run, but it is off']];

const clock = (at: number, week: boolean) => new Date(at * 1000).toLocaleString([], week ? { weekday: 'short', day: 'numeric' } : { hour: 'numeric', minute: '2-digit' });
const full = (at: number) => new Date(at * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

function words(m: Mark): string {
  return m.count === 1 ? `${full(m.from)}: ${m.says}` : `${m.count} times, ${full(m.from)} to ${full(m.to)}: ${m.says}`;
}

/** Every schedule and trigger on a line of its own: what it did, now, and what is coming. */
export function AutomationTimeline({ projectId, automations }: { projectId: string; automations: Automation[] }) {
  // With everything off, a day would only show what isn't going to happen.
  const [span, setSpan] = useState<keyof typeof REACH>(() => (automations.some((a) => a.on) ? 'day' : 'week'));
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now() / 1000), 60_000); return () => clearInterval(t); }, []);
  const { data, error, isPending } = useQuery({
    queryKey: ['automation-timeline', projectId, span], queryFn: () => automationsApi.timeline(projectId, span === 'day' ? 1 : 7),
    placeholderData: keepPreviousData, refetchInterval: 60_000, retry: false,
  });
  const reach = REACH[span];
  const lines = useMemo(() => timeline(automations, data ?? {}, now, reach), [automations, data, now, reach]);
  const busy = lines.filter((l) => l.marks.length > 0);
  const shown = all ? lines : busy;
  const on = automations.filter((a) => a.on).length;
  const grid = 'grid grid-cols-[minmax(160px,260px)_1fr] items-center gap-4';

  return (
    <div className="px-8 py-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <p className="text-sm text-gray-700">
          {on === 0 ? 'Everything here is off, so nothing starts by itself.' : `${on} of ${automations.length} ${on === 1 ? 'is' : 'are'} on.`}
          {isPending && <span role="status" className="ml-3 inline-flex items-center gap-1.5 text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Getting what they did…</span>}
        </p>
        <div className="inline-flex rounded-md bg-gray-100 p-0.5" role="group" aria-label="How far to look">
          {([['day', 'A day each way'], ['week', 'A week each way']] as const).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={span === id} onClick={() => setSpan(id)} className={`rounded px-2.5 py-1 text-xs ${span === id ? 'bg-white font-medium text-gray-900 shadow-sm' : 'text-gray-600'}`}>{label}</button>
          ))}
        </div>
      </div>
      {error && !data && <p role="alert" className="mb-3 text-sm text-red-700">What they did couldn't be read: {friendlyError((error as any)?.response?.data?.detail ?? String(error)).summary}</p>}
      <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600">
        {LEGEND.map(([tone, label]) => <li key={tone} className="flex items-center gap-1.5"><span className={`h-3 w-2 rounded-sm ${LOOK[tone]}`} aria-hidden /> {label}</li>)}
      </ul>
      <div className={`${grid} sticky top-0 z-10 border-b border-gray-200 bg-white pb-1 text-[11px] text-gray-500`}>
        <span />
        <div className="relative h-4">
          {[0, 0.25, 0.5, 0.75, 1].map((x) => (
            <span key={x} className={`absolute whitespace-nowrap ${x === 0.5 ? 'font-semibold text-gray-900' : ''}`} style={{ left: `${x * 100}%`, transform: `translateX(-${x * 100}%)` }}>{x === 0.5 ? 'Now' : clock(now - reach + 2 * reach * x, span === 'week')}</span>
          ))}
        </div>
      </div>
      <ul>
        {shown.map(({ automation: a, marks }) => (
          <li key={`${a.kind}:${a.code_location}:${a.name}`} className={`${grid} border-b border-gray-100 py-1.5`}>
            <div className="min-w-0">
              <span className={`block truncate text-xs font-medium ${a.on ? 'text-gray-900' : 'text-gray-500'}`} title={a.name}>{scheduleName(a.name)}</span>
              <span className="block truncate text-[11px] text-gray-500">{[a.on ? null : 'Off', a.kind === 'sensor' ? 'Trigger' : null, a.code_location].filter(Boolean).join(' · ')}</span>
            </div>
            <div className="relative h-6 rounded bg-gray-50">
              <span className="absolute inset-y-0 left-1/2 w-px bg-gray-900" aria-hidden />
              {marks.map((m) => {
                const place = { left: `${m.left * 100}%`, width: `calc(${100 / PARTS}% - 1px)`, minWidth: 4 };
                // A backfill has a short name of its own, and no page here.
                const runs = m.runs.filter((r) => r.id.length === 36);
                const run = runs.find((r) => r.status === 'FAILURE') ?? runs[0];
                return run
                  ? <button key={`${m.from}`} type="button" onClick={() => openRun(run.id)} aria-label={`${words(m)}. Open the run`} title={words(m)} style={place} className={`absolute inset-y-1 rounded-sm hover:ring-2 hover:ring-gray-900 ${LOOK[m.tone]}`} />
                  : <span key={`${m.from}`} role="img" aria-label={words(m)} title={words(m)} style={place} className={`absolute inset-y-1 rounded-sm ${LOOK[m.tone]}`} />;
              })}
            </div>
          </li>
        ))}
      </ul>
      {!isPending && lines.length > busy.length && (
        <p className="mt-3 text-xs text-gray-600">
          {all ? '' : `${lines.length - busy.length} more did nothing in this time. `}
          <button type="button" onClick={() => setAll(!all)} className="text-primary hover:underline">{all ? 'Hide those that did nothing' : 'Show them too'}</button>
        </p>
      )}
    </div>
  );
}
