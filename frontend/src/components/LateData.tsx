import { useEffect, useMemo, useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { byGroup, howLong, judge, ruleWords, stateWords, worstFirst, type Judged, type LateState } from '@/lib/lateData';
import type { PrimitiveItem } from '@/services/api';

const DAY = 86_400;
const STATES: Array<{ id: LateState; label: string; about: string; dot: string }> = [
  { id: 'danger', label: 'In danger', about: 'Will be late soon', dot: 'bg-amber-400' },
  { id: 'late', label: 'Late', about: 'Should have been updated by now', dot: 'bg-red-600' },
  { id: 'on_time', label: 'On time', about: 'Updated as it should be', dot: 'bg-emerald-500' },
  { id: 'unknown', label: 'Not known yet', about: 'Dagster has nothing on it yet', dot: 'bg-gray-300' },
];
const LEGEND = [['bg-amber-400', 'In danger'], ['bg-red-300', 'Late, under a day'], ['bg-red-500', 'Late, up to a week'], ['bg-red-800', 'Late, over a week'], ['bg-emerald-500', 'On time'], ['bg-gray-300', 'Not known yet']];

function colour(j: Judged, now: number): string {
  if (j.state !== 'late') return STATES.find((s) => s.id === j.state)!.dot;
  const by = j.due ? now - j.due : 0;
  return by > 7 * DAY ? 'bg-red-800' : by > DAY ? 'bg-red-500' : 'bg-red-300';
}

const title = (rule: PrimitiveItem) => readable((rule.asset_key || rule.name).split('/').pop()!);

/** Which data is late, which is about to be, and where: a square for every rule, then the ones to look at in words. */
export function LateData({ rules, onOpen, onChange, onRemove }: {
  rules: PrimitiveItem[]; onOpen: (assetKey: string, codeLocation?: string) => void;
  /** Only for rules made here. */
  onChange?: (rule: PrimitiveItem) => void; onRemove?: (rule: PrimitiveItem) => void;
}) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now() / 1000), 60_000); return () => clearInterval(t); }, []);
  const all = useMemo(() => rules.map((r) => judge(r, now)).sort(worstFirst), [rules, now]);
  const groups = useMemo(() => byGroup(all), [all]);
  const count = (s: LateState) => all.filter((j) => j.state === s).length;
  const [picked, setPicked] = useState<LateState | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [most, setMost] = useState(25);
  const shown = all.filter((j) => (!picked || j.state === picked) && (!group || (j.rule.group || 'No group') === group));
  const open = (j: Judged) => onOpen(j.rule.asset_key || j.rule.name, j.rule.code_location);

  return (
    <div className="space-y-6 px-8 py-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {STATES.map((s) => (
          <button key={s.id} type="button" aria-pressed={picked === s.id} onClick={() => { setPicked(picked === s.id ? null : s.id); setMost(25); }}
            className={`rounded-lg border bg-white p-3 text-left hover:bg-gray-50 ${picked === s.id ? 'border-primary ring-1 ring-primary' : 'border-gray-200'}`}>
            <span className="flex items-center gap-2 text-sm text-gray-700"><span className={`h-2.5 w-2.5 rounded-sm ${s.dot}`} aria-hidden /> {s.label}</span>
            <span className="mt-1 block text-2xl font-semibold text-gray-900">{count(s.id)}</span>
            <span className="block text-xs text-gray-500">{s.about}</span>
          </button>
        ))}
      </div>

      <section aria-label="By group">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <h3 className="text-sm font-semibold text-gray-900">By group</h3>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600">
            {LEGEND.map(([c, label]) => <li key={label} className="flex items-center gap-1.5"><span className={`h-2.5 w-2.5 rounded-sm ${c}`} aria-hidden /> {label}</li>)}
          </ul>
        </div>
        <ul className="grid gap-x-6 gap-y-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
          {groups.map((g) => (
            <li key={g.name} className="min-w-0">
              <button type="button" aria-pressed={group === g.name} title={`Only list ${g.name}`} onClick={() => { setGroup(group === g.name ? null : g.name); setMost(25); }}
                className={`flex w-full items-baseline justify-between gap-2 text-left text-xs hover:underline ${group === g.name ? 'font-semibold text-primary' : 'text-gray-700'}`}>
                <span className="truncate">{g.name}</span>
                <span className="shrink-0 text-gray-500">{g.look ? `${g.look} of ${g.items.length}` : g.items.length}</span>
              </button>
              <div className="mt-1 flex flex-wrap gap-0.5">
                {g.items.map((j) => {
                  const says = `${title(j.rule)}: ${stateWords(j, now)}`;
                  return <button key={`${j.rule.code_location}:${j.rule.name}`} type="button" aria-label={says} title={`${says}\n${ruleWords(j.rule)}\n${j.rule.asset_key}`} onClick={() => open(j)}
                    className={`h-4 w-4 rounded-sm hover:ring-2 hover:ring-gray-900 ${colour(j, now)} ${picked && j.state !== picked ? 'opacity-20' : ''}`} />;
                })}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Rules">
        <h3 className="mb-2 text-sm font-semibold text-gray-900">
          {picked ? STATES.find((s) => s.id === picked)!.label : 'All rules, what to look at first'}{group && ` in ${group}`} <span className="font-normal text-gray-500">{shown.length}</span>
          {(picked || group) && <button type="button" onClick={() => { setPicked(null); setGroup(null); }} className="ml-3 text-xs font-normal text-primary hover:underline">Show all</button>}
        </h3>
        {shown.length === 0 ? <p className="text-sm text-gray-500">None right now.</p> : (
          <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
            {shown.slice(0, most).map((j) => (
              <li key={`${j.rule.code_location}:${j.rule.name}`} className="flex items-center">
                <button type="button" onClick={() => open(j)} title={j.rule.asset_key} className="flex min-w-0 flex-1 items-center gap-4 px-4 py-2.5 text-left hover:bg-gray-50">
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-sm ${colour(j, now)}`} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-gray-900">{title(j.rule)}</span>
                    <span className="block truncate text-xs text-gray-500">{[j.rule.group, j.rule.code_location].filter(Boolean).join(' · ')}</span>
                  </span>
                  <span className="hidden w-64 shrink-0 text-xs text-gray-600 md:block">{ruleWords(j.rule)}</span>
                  <span className="hidden w-40 shrink-0 text-xs text-gray-600 lg:block">{j.rule.last_updated ? `Updated ${howLong(now - j.rule.last_updated)} ago` : 'Never updated'}</span>
                  <span className={`w-32 shrink-0 text-right text-xs font-medium ${j.state === 'late' ? 'text-red-700' : j.state === 'danger' ? 'text-amber-700' : 'text-gray-700'}`}>{stateWords(j, now)}</span>
                </button>
                {j.rule.rule && onChange && onRemove && (
                  <span className="flex shrink-0 gap-1 pr-3">
                    <button type="button" aria-label={`Change the rule for ${title(j.rule)}`} title="Change" onClick={() => onChange(j.rule)} className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900"><Pencil className="h-4 w-4" /></button>
                    <button type="button" aria-label={`Remove the rule for ${title(j.rule)}`} title="Remove" onClick={() => onRemove(j.rule)} className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900"><Trash2 className="h-4 w-4" /></button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {shown.length > most && <button type="button" onClick={() => setMost(most + 100)} className="mt-3 text-sm text-primary hover:underline">Show more ({shown.length - most} left)</button>}
      </section>
    </div>
  );
}
