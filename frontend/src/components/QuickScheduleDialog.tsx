import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CalendarClock, GitPullRequest, Laptop, Loader2, Search, X } from 'lucide-react';
import {
  SANDBOX_LOCATION, WEEKDAYS, buildAttributes, describeWhen, isValidCron, splitByLocation, suggestName,
  type Cadence, type PickableAsset, type ScheduleAttributes, type When,
} from '@/lib/quickSchedule';

export interface QuickSchedulePlan {
  /** One entry per code location; SANDBOX_LOCATION entries go to the laptop sandbox, the rest become drafts. */
  parts: Array<{ location: string; attributes: ScheduleAttributes }>;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assets: PickableAsset[];
  onCreate: (plan: QuickSchedulePlan) => Promise<void>;
  /** "All schedule options": the full Add component dialog, filtered to schedules. */
  onOpenFullDialog: () => void;
}

const CADENCES: Array<{ id: Cadence; label: string }> = [
  { id: 'hourly', label: 'Every hour' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Every week' },
  { id: 'custom', label: 'Custom' },
];

const LIST_LIMIT = 200;

export function QuickScheduleDialog({ open, onOpenChange, assets, onCreate, onOpenFullDialog }: Props) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [when, setWhen] = useState<When>({ cadence: 'daily', time: '06:00', weekday: 1, cron: '0 6 * * *' });
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [timezone, setTimezone] = useState(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
  });
  const [startNow, setStartNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery(''); setPicked(new Set()); setName(''); setNameTouched(false); setError(null); setBusy(false);
  }, [open]);

  const byKey = useMemo(() => new Map(assets.map((a) => [`${a.location}::${a.key}`, a])), [assets]);
  const pickedAssets = useMemo(() => [...picked].map((id) => byKey.get(id)).filter((a): a is PickableAsset => !!a), [picked, byKey]);

  useEffect(() => {
    if (!nameTouched) setName(suggestName(pickedAssets, when));
  }, [pickedAssets, when, nameTouched]);

  // Matches, grouped by "group · location" so a whole group can be picked at once.
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = q
      ? assets.filter((a) => a.key.toLowerCase().includes(q) || a.group.toLowerCase().includes(q) || a.location.toLowerCase().includes(q))
      : assets;
    const out = new Map<string, PickableAsset[]>();
    for (const a of matches.slice(0, LIST_LIMIT)) {
      const g = `${a.group || 'default'}\u0000${a.location}`;
      const list = out.get(g) ?? [];
      list.push(a);
      out.set(g, list);
    }
    return { entries: [...out.entries()], total: matches.length };
  }, [assets, query]);

  const id = (a: PickableAsset) => `${a.location}::${a.key}`;
  const toggle = (a: PickableAsset) => setPicked((prev) => {
    const next = new Set(prev);
    next.has(id(a)) ? next.delete(id(a)) : next.add(id(a));
    return next;
  });
  const toggleGroup = (list: PickableAsset[]) => setPicked((prev) => {
    const next = new Set(prev);
    const all = list.every((a) => next.has(id(a)));
    for (const a of list) all ? next.delete(id(a)) : next.add(id(a));
    return next;
  });

  const split = useMemo(() => splitByLocation(pickedAssets), [pickedAssets]);
  const deploymentLocations = [...split.keys()].filter((l) => l !== SANDBOX_LOCATION);
  const hasSandbox = split.has(SANDBOX_LOCATION);
  const cronOk = when.cadence !== 'custom' || isValidCron(when.cron);
  const nameOk = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  const canCreate = pickedAssets.length > 0 && cronOk && nameOk && !busy;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true); setError(null);
    try {
      const multi = split.size > 1;
      const parts = [...split.entries()].map(([location, list]) => ({
        location,
        attributes: buildAttributes({
          name: multi ? `${name}_${location === SANDBOX_LOCATION ? 'sandbox' : location.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}` : name,
          when, assets: list, timezone, startNow,
        }),
      }));
      await onCreate({ parts });
      onOpenChange(false);
    } catch (e: any) {
      setError(e?.response?.data?.detail || e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content className="fixed left-1/2 top-[6vh] z-50 w-[640px] max-w-[95vw] -translate-x-1/2 rounded-lg bg-white shadow-2xl border border-gray-200 flex flex-col max-h-[88vh]">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3 flex-shrink-0">
            <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <CalendarClock className="w-4 h-4 text-primary" /> New schedule
            </Dialog.Title>
            <Dialog.Close className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close">
              <X className="w-4 h-4" />
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">Pick what to run and when.</Dialog.Description>

          <div className="px-5 py-4 space-y-5 overflow-auto">
            {/* What */}
            <section>
              <h3 className="text-sm font-semibold text-gray-900 mb-2">1. What should run?</h3>
              <div className="relative mb-2">
                <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${assets.length} tables and files by name or group`}
                  className="w-full pl-8 pr-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-primary/40"
                  autoFocus
                />
              </div>
              <div className="h-56 overflow-auto border border-gray-200 rounded-md">
                {assets.length === 0 ? (
                  <div className="p-3 text-xs text-gray-500">No tables or files to schedule yet.</div>
                ) : groups.entries.length === 0 ? (
                  <div className="p-3 text-xs text-gray-500">Nothing matches "{query}".</div>
                ) : groups.entries.map(([g, list]) => {
                  const [group, location] = g.split('\u0000');
                  const all = list.every((a) => picked.has(id(a)));
                  return (
                    <div key={g} className="border-b border-gray-100 last:border-0">
                      <label className="flex items-center gap-2 px-3 py-1.5 bg-gray-50 text-xs font-medium text-gray-700 cursor-pointer sticky top-0">
                        <input type="checkbox" checked={all} onChange={() => toggleGroup(list)} />
                        <span>{group}</span>
                        <span className="text-gray-400 font-normal">
                          {location === SANDBOX_LOCATION ? 'your sandbox' : location} · {list.length}
                        </span>
                        <span className="ml-auto text-[11px] text-primary font-normal">{all ? 'Clear group' : 'Whole group'}</span>
                      </label>
                      {list.map((a) => (
                        <label key={id(a)} className="flex items-center gap-2 px-3 py-1 pl-8 text-sm text-gray-800 hover:bg-gray-50 cursor-pointer">
                          <input type="checkbox" checked={picked.has(id(a))} onChange={() => toggle(a)} />
                          <span className="font-mono text-[13px] truncate">{a.key}</span>
                        </label>
                      ))}
                    </div>
                  );
                })}
                {groups.total > LIST_LIMIT && (
                  <div className="p-2 text-[11px] text-gray-500 text-center">Showing the first {LIST_LIMIT} of {groups.total}. Search to narrow it down.</div>
                )}
              </div>
              <p className="mt-1.5 text-xs text-gray-600">
                {pickedAssets.length === 0 ? 'Nothing picked yet.' : `${pickedAssets.length} picked.`}
              </p>
            </section>

            {/* When */}
            <section>
              <h3 className="text-sm font-semibold text-gray-900 mb-2">2. When?</h3>
              <div className="flex flex-wrap gap-1.5 mb-3" role="radiogroup" aria-label="How often">
                {CADENCES.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={when.cadence === c.id}
                    onClick={() => setWhen((w) => ({ ...w, cadence: c.id }))}
                    className={`px-3 py-1.5 text-sm rounded-md border ${when.cadence === c.id ? 'bg-primary text-white border-primary' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                {when.cadence === 'weekly' && (
                  <>
                    <span>on</span>
                    <select value={when.weekday} onChange={(e) => setWhen((w) => ({ ...w, weekday: Number(e.target.value) }))} className="px-2 py-1.5 border border-gray-300 rounded-md">
                      {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                    </select>
                  </>
                )}
                {when.cadence === 'hourly' && (
                  <>
                    <span>at minute</span>
                    <input
                      type="number" min={0} max={59}
                      value={parseInt(when.time.split(':')[1] || '0', 10)}
                      onChange={(e) => setWhen((w) => ({ ...w, time: `00:${String(Math.min(59, Math.max(0, Number(e.target.value) || 0))).padStart(2, '0')}` }))}
                      className="w-16 px-2 py-1.5 border border-gray-300 rounded-md"
                    />
                  </>
                )}
                {(when.cadence === 'daily' || when.cadence === 'weekdays' || when.cadence === 'weekly') && (
                  <>
                    <span>at</span>
                    <input type="time" value={when.time} onChange={(e) => setWhen((w) => ({ ...w, time: e.target.value || '06:00' }))} className="px-2 py-1.5 border border-gray-300 rounded-md" />
                  </>
                )}
                {when.cadence === 'custom' && (
                  <input
                    value={when.cron}
                    onChange={(e) => setWhen((w) => ({ ...w, cron: e.target.value }))}
                    placeholder="0 6 * * *"
                    aria-label="Cron expression"
                    className={`w-40 px-2 py-1.5 font-mono border rounded-md ${cronOk ? 'border-gray-300' : 'border-red-400'}`}
                  />
                )}
                {when.cadence !== 'hourly' && (
                  <span className="text-gray-500">
                    in <input value={timezone} onChange={(e) => setTimezone(e.target.value)} aria-label="Time zone" className="w-44 px-2 py-1 text-xs border border-gray-300 rounded-md" />
                  </span>
                )}
              </div>
              <p className={`mt-2 text-sm ${cronOk ? 'text-gray-900' : 'text-red-700'}`}>{describeWhen(when)}</p>
            </section>

            {/* Name + on/off */}
            <section className="flex flex-wrap items-end gap-4">
              <label className="text-xs text-gray-600">
                Name
                <input
                  value={name}
                  onChange={(e) => { setName(e.target.value); setNameTouched(true); }}
                  className={`block mt-1 w-56 px-2 py-1.5 text-sm font-mono border rounded-md ${nameOk || !name ? 'border-gray-300' : 'border-red-400'}`}
                />
                {!nameOk && name && <span className="block mt-0.5 text-[11px] text-red-700">Letters, numbers and _ only; can't start with a number.</span>}
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700 pb-1.5">
                <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
                Turn it on as soon as it lands
              </label>
            </section>

            {/* Where it goes */}
            {pickedAssets.length > 0 && (
              <section className="rounded-md border border-gray-200 bg-gray-50 p-3 text-xs text-gray-700 space-y-1.5">
                {deploymentLocations.length > 0 && (
                  <p className="flex gap-2">
                    <GitPullRequest className="w-3.5 h-3.5 text-primary flex-shrink-0 mt-0.5" />
                    <span>
                      {deploymentLocations.length === 1
                        ? <>Saved as a draft for <strong>{deploymentLocations[0]}</strong>.</>
                        : <>Saved as {deploymentLocations.length} drafts, one per code location ({deploymentLocations.join(', ')}).</>}
                      {' '}Nothing changes in Dagster+ until you open a pull request from the Drafts panel and it's merged.
                    </span>
                  </p>
                )}
                {hasSandbox && (
                  <p className="flex gap-2">
                    <Laptop className="w-3.5 h-3.5 text-emerald-700 flex-shrink-0 mt-0.5" />
                    <span>Sandbox tables and files get a schedule in your laptop sandbox, so you can try it right away.</span>
                  </p>
                )}
              </section>
            )}
            {error && <div className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700">{error}</div>}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-gray-200 px-5 py-3 flex-shrink-0">
            <button type="button" onClick={() => { onOpenChange(false); onOpenFullDialog(); }} className="text-xs text-gray-600 hover:text-gray-900 underline">
              All schedule options…
            </button>
            <div className="flex items-center gap-2">
              <Dialog.Close className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded-md" disabled={busy}>Cancel</Dialog.Close>
              <button
                type="button"
                onClick={create}
                disabled={!canCreate}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-primary text-white rounded-md hover:bg-accent disabled:opacity-50"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {busy ? 'Creating…' : 'Create schedule'}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
