import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CalendarClock, GitPullRequest, Laptop, Loader2, X } from 'lucide-react';
import {
  SANDBOX_LOCATION, buildAttributes, isValidCron, splitByLocation, suggestName,
  type PickableAsset, type ScheduleAttributes, type When,
} from '@/lib/quickSchedule';
import { useProjectStore } from '@/hooks/useProject';
import { sayStart } from '@/lib/pipelines';
import { PipelinePicture } from './PipelinePicture';
import { pickId, StepPicker } from './StepPicker';
import { WhenPicker } from './WhenPicker';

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

export function QuickScheduleDialog({ open, onOpenChange, assets, onCreate, onOpenFullDialog }: Props) {
  const project = useProjectStore((s) => s.currentProject);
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
    setPicked(new Set()); setName(''); setNameTouched(false); setError(null); setBusy(false);
  }, [open]);

  const byKey = useMemo(() => new Map(assets.map((a) => [pickId(a), a])), [assets]);
  const pickedAssets = useMemo(() => [...picked].map((id) => byKey.get(id)).filter((a): a is PickableAsset => !!a), [picked, byKey]);

  useEffect(() => {
    if (!nameTouched) setName(suggestName(pickedAssets, when));
  }, [pickedAssets, when, nameTouched]);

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
              <StepPicker assets={assets} picked={picked} onChange={setPicked} label="Search tables and files" />
              <p className="mt-1.5 text-xs text-gray-600">
                {pickedAssets.length === 0 ? 'Nothing picked yet.' : `${pickedAssets.length} picked.`}
              </p>
            </section>

            {/* When */}
            <section>
              <h3 className="text-sm font-semibold text-gray-900 mb-2">2. When?</h3>
              <WhenPicker when={when} setWhen={setWhen} timezone={timezone} setTimezone={setTimezone} />
            </section>

            {project && pickedAssets.length > 0 && <PipelinePicture project={project} shown={{ keys: pickedAssets.map((a) => a.key), starts: [sayStart({ kind: 'time', when, timezone })] }} tallest={240} />}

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
