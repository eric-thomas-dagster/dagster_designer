import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, Loader2, Play, X } from 'lucide-react';
import { partitionsApi, type PartitionDef, type RunSetting, type StepRunSettings } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { canRunPart, partQuestion } from '@/lib/whichPart';
import { pipelineName } from '@/lib/pipelines';
import { humanize } from '@/lib/planSummary';
import { shown, toConfig, type Typed } from '@/lib/runSettings';
import { stepTitle } from '@/lib/stepTitle';

interface RunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  assetKeys: string[];
  /** The pipeline being run, when it is one. */
  jobName?: string;
  /** Says itself how the run went: this has closed by then. */
  onLaunch: (config?: Record<string, any>, tags?: Record<string, string>, partition?: string) => Promise<void>;
  /** Opened to change something for this run, so "More options" is open from the start. */
  withOptions?: boolean;
}

const FIELD = 'mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary';

/** Asks only what a run needs: which day (or week, region, ...), and under "More options" what its steps can be told for this one run. */
export function RunDialog({ open, onOpenChange, projectId, assetKeys, jobName, onLaunch, withOptions = false }: RunDialogProps) {
  const live = useProjectStore((s) => { const p = s.currentProject as any; return p?.is_dagster_plus ? p.dagster_plus_deployment || 'Dagster+' : ''; });
  // Callers make the list anew on every render, and a lookup must not start over each time.
  const keyList = assetKeys.join('\n');
  const keys = useMemo(() => keyList.split('\n').filter(Boolean), [keyList]);
  const [parts, setParts] = useState<PartitionDef | null>(null);
  const [part, setPart] = useState('');
  const [lookedUp, setLookedUp] = useState(false);
  const [more, setMore] = useState(withOptions);
  const [steps, setSteps] = useState<StepRunSettings[] | null>(null);
  const [stepsProblem, setStepsProblem] = useState(false);
  const [typed, setTyped] = useState<Typed>({});
  const [tags, setTags] = useState<Record<string, string>>({});
  const [newTag, setNewTag] = useState({ name: '', value: '' });

  useEffect(() => {
    if (!open) return;
    setMore(withOptions); setSteps(null); setStepsProblem(false); setTyped({}); setTags({}); setNewTag({ name: '', value: '' });
  }, [open, withOptions, keyList, projectId]);

  // A pipeline's steps are made in the same parts, so the first one answers for all.
  const askAbout = jobName || keys.length === 1 ? keys[0] : undefined;
  useEffect(() => {
    setParts(null); setPart(''); setLookedUp(!askAbout);
    if (!open || !askAbout) return;
    let current = true;
    partitionsApi.getPartitionInfo(projectId, askAbout)
      .then((r) => {
        if (!current || !r.is_partitioned) return;
        setParts(r.partitions_def ?? { type: '' });
        setPart(r.partitions_def?.partition_keys?.slice(-1)[0] ?? '');
      })
      .catch((e) => console.error('Could not look up the parts:', e))
      .finally(() => { if (current) setLookedUp(true); });
    return () => { current = false; };
  }, [open, askAbout, projectId]);

  useEffect(() => {
    if (!open || !more) return;
    let current = true;
    partitionsApi.getRunSettings(projectId, keys)
      .then((r) => { if (current) setSteps(r.steps); })
      .catch((e) => { console.error('Could not look up the run settings:', e); if (current) { setSteps([]); setStepsProblem(true); } });
    return () => { current = false; };
  }, [open, more, keys, projectId]);

  const ask = partQuestion(parts);
  const partKeys = parts?.partition_keys || [];
  const partReady = !parts || (partKeys.length ? canRunPart(part, parts) : !!part.trim());
  const { config, problems } = useMemo(() => toConfig(steps ?? [], typed), [steps, typed]);
  const ready = lookedUp && partReady && !(more && !steps) && !Object.keys(problems).length;
  const name = jobName ? pipelineName(jobName) : keys.length === 1 ? stepTitle(keys[0]) : 'everything';

  const run = () => {
    const all = newTag.name.trim() ? { ...tags, [newTag.name.trim()]: newTag.value.trim() } : tags;
    onOpenChange(false);
    void onLaunch(config, Object.keys(all).length ? all : undefined, part.trim() || undefined).catch(() => undefined);
  };
  const addTag = () => {
    if (!newTag.name.trim()) return;
    setTags((t) => ({ ...t, [newTag.name.trim()]: newTag.value.trim() }));
    setNewTag({ name: '', value: '' });
  };
  const change = (op: string, field: string, text: string) => setTyped((t) => ({ ...t, [op]: { ...t[op], [field]: text } }));

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className={`fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl ${more ? 'max-w-md' : 'max-w-sm'}`}>
          <div className="flex items-start justify-between gap-3 px-5 pt-5">
            <Dialog.Title className="text-lg font-semibold text-gray-900">{!lookedUp ? 'One moment…' : parts ? ask.title : `Run ${name}?`}</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"><X className="h-5 w-5" /></Dialog.Close>
          </div>
          <form className="flex min-h-0 flex-col" onSubmit={(e) => { e.preventDefault(); if (ready) run(); }}>
            <div className="min-h-0 overflow-y-auto px-5 pb-1">
              <Dialog.Description className="mt-1 text-sm text-gray-600">
                {!lookedUp ? 'Looking up what can be run.' : <>
                  {parts && <><span className="font-medium">{name}</span> runs one {ask.label.toLowerCase()} at a time. </>}
                  {live ? `It runs now in ${live}, with the live data.` : !parts && 'It runs now, on this computer.'}
                </>}
              </Dialog.Description>
              {!lookedUp && <Loader2 className="my-6 h-5 w-5 animate-spin text-gray-400" aria-hidden />}
              {lookedUp && parts && (
                <label className="mt-4 block text-sm font-medium text-gray-700">
                  {ask.label}
                  {ask.calendar ? (
                    <input type="date" value={part} min={partKeys[0]} max={partKeys[partKeys.length - 1]} onChange={(e) => setPart(e.target.value)} className={FIELD} />
                  ) : partKeys.length ? (
                    <select value={part} onChange={(e) => setPart(e.target.value)} className={FIELD}>
                      {[...partKeys].reverse().map((k) => <option key={k} value={k}>{k}</option>)}
                    </select>
                  ) : (
                    <input value={part} onChange={(e) => setPart(e.target.value)} className={FIELD} />
                  )}
                </label>
              )}
              {lookedUp && ask.calendar && !partReady && <p className="mt-2 text-sm text-amber-700">Choose a day from {partKeys[0]} to {partKeys[partKeys.length - 1]}.</p>}

              {lookedUp && (
                <button type="button" aria-expanded={more} onClick={() => setMore(!more)} className="mt-4 flex items-center gap-1 text-sm text-gray-500 hover:text-gray-800">
                  {more ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} More options
                </button>
              )}
              {lookedUp && more && (
                <div className="mt-2 space-y-4 border-l border-gray-200 pl-4">
                  {!steps ? (
                    <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking up what you can change…</p>
                  ) : steps.length === 0 ? (
                    <p className="text-sm text-gray-500">{stepsProblem ? "Couldn't look up what you can change for this run. It can still run as it is set up." : 'Nothing to set for a single run here. To change how a step works, open it on the map.'}</p>
                  ) : steps.map((step) => {
                    const fields = (
                      <div className="space-y-3">
                        {step.fields.filter(canAsk).map((f) => (
                          <Setting key={f.name} field={f} text={typed[step.op_name]?.[f.name] ?? shown(f.default)} onChange={(t) => change(step.op_name, f.name, t)}
                            problem={typed[step.op_name]?.[f.name] !== undefined ? problems[step.op_name]?.[f.name] : undefined} />
                        ))}
                        {step.fields.some((f) => !canAsk(f)) && (
                          <p className="text-xs text-gray-500">Can only be set in Dagster itself: {step.fields.filter((f) => !canAsk(f)).map((f) => humanize(f.name)).join(', ')}.</p>
                        )}
                      </div>
                    );
                    return keys.length === 1 ? <div key={step.op_name}>{fields}</div> : (
                      <details key={step.op_name} open={steps.length === 1 || step.fields.some((f) => f.required)}>
                        <summary className="cursor-pointer text-sm font-medium text-gray-900">{stepTitle(step.asset_key)}</summary>
                        <div className="mt-2 pl-4">{fields}</div>
                      </details>
                    );
                  })}
                  <div>
                    <p className="text-sm font-medium text-gray-700">Tags</p>
                    <p className="text-xs text-gray-500">Words to find this run by later, such as team and finance.</p>
                    {Object.entries(tags).map(([k, v]) => (
                      <span key={k} className="mr-2 mt-2 inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-0.5 text-xs text-gray-700">
                        {k}{v && `: ${v}`}
                        <button type="button" aria-label={`Remove ${k}`} onClick={() => setTags(({ [k]: _, ...rest }) => rest)} className="text-gray-400 hover:text-gray-700"><X className="h-3 w-3" /></button>
                      </span>
                    ))}
                    <div className="flex items-end gap-2" onKeyDown={(e) => { if (e.key === 'Enter' && newTag.name.trim()) { e.preventDefault(); addTag(); } }}>
                      <input aria-label="Tag name" placeholder="Name" value={newTag.name} onChange={(e) => setNewTag((t) => ({ ...t, name: e.target.value }))} className={FIELD} />
                      <input aria-label="Tag value" placeholder="Value" value={newTag.value} onChange={(e) => setNewTag((t) => ({ ...t, value: e.target.value }))} className={FIELD} />
                      <button type="button" onClick={addTag} disabled={!newTag.name.trim()} className="rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-40">Add</button>
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 px-5 pb-5 pt-4">
              <Dialog.Close className="rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100">Cancel</Dialog.Close>
              <button type="submit" disabled={!ready} className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
                <Play className="h-4 w-4" /> Run
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Something a plain field can ask for. The rest needs JSON, so it is only asked for when the step can't run without it. */
const canAsk = (f: RunSetting) => f.kind !== 'other' || f.required;

function Setting({ field, text, onChange, problem }: { field: RunSetting; text: string; onChange: (text: string) => void; problem?: string }) {
  const say = { value: text, onChange: (e: { target: { value: string } }) => onChange(e.target.value), className: FIELD };
  const label = `${humanize(field.name)}${field.required ? ' (needed)' : ''}`;
  const below = <>
    {field.description && <span className="mt-1 block text-xs font-normal text-gray-500">{field.description.split(/(?<=\.)\s/)[0]}</span>}
    {problem && <span role="alert" className="mt-1 block text-xs font-normal text-red-600">{problem}</span>}
  </>;
  if (field.kind === 'yes_no' && typeof field.default === 'boolean') {
    return (
      <label className="block text-sm font-medium text-gray-700">
        <span className="flex items-center gap-2"><input type="checkbox" checked={text === 'true'} onChange={(e) => onChange(String(e.target.checked))} /> {label}</span>
        {below}
      </label>
    );
  }
  const options = field.kind === 'yes_no' ? [['true', 'Yes'], ['false', 'No']] : field.choices?.map((c) => [c, c]);
  return (
    <label className="block text-sm font-medium text-gray-700">
      {label}
      {options ? (
        <select {...say}>{!shown(field.default) && <option value="">{field.required ? 'Choose one' : 'As it is set up'}</option>}{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      ) : field.kind === 'list' ? <textarea {...say} rows={3} placeholder="One per line" />
        : field.kind === 'other' ? <textarea {...say} rows={3} placeholder="As JSON" />
        : <input {...say} inputMode={field.kind === 'text' ? undefined : 'decimal'} />}
      {below}
    </label>
  );
}
