import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Clock, FolderOpen, Loader2, Trash2, Workflow } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { toId } from '@/lib/agentFlow';
import { freeName, takenNames } from '@/lib/documentSources';
import { friendlyError } from '@/lib/friendlyError';
import { installBatch } from '@/lib/installViaCli';
import { FILE_KINDS, jobPiece, pipelineItems, pipelineName, runnableSteps, sayStart, startersOf, startItems, startOf, whatIsWrong, type Start, type StartKind } from '@/lib/pipelines';
import { scheduleName } from '@/lib/runName';
import api, { projectsApi } from '@/services/api';
import { BackButton } from './BackButton';
import { notify } from './Notifications';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { PipelinePicture } from './PipelinePicture';
import { pickId, StepPicker } from './StepPicker';
import { Field, INPUT, Part } from './TemplateForm';
import { WhenPicker } from './WhenPicker';

const localTimezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const fresh = (kind: StartKind): Start => (kind === 'time' ? { kind, when: { cadence: 'daily', time: '08:00', weekday: 1, cron: '0 8 * * *' }, timezone: localTimezone() }
  : kind === 'files' ? { kind, folder: '', files: '.*' } : { kind, steps: [] });
const WAYS = [{ kind: 'time', label: 'At a time', icon: Clock }, { kind: 'files', label: 'When a file arrives', icon: FolderOpen }, { kind: 'after', label: 'After another step', icon: Workflow }] as const;
const asKeys = (picked: Set<string>) => [...picked].map((p) => p.slice(p.indexOf('::') + 2));
const asPicked = (keys: string[]) => new Set(keys.map((k) => pickId({ key: k, group: '', location: '' })));

/** Which steps run together, and what starts them, with a picture that follows along. With `job`, it changes one that is there. */
export function PipelineForm({ job, startWith, steps: first = [], onDone, onAllOptions }: {
  job?: string; startWith?: StartKind; steps?: string[]; onDone: () => void;
  /** The older form, with every setting and other kinds of trigger. */
  onAllOptions?: () => void;
}) {
  const project = useProjectStore((s) => s.currentProject)!;
  const queryClient = useQueryClient();
  const was = job ? jobPiece(project, job) : undefined;
  const had = useMemo(() => (job ? startersOf(project, job) : []), [project, job]);
  const taken = useMemo(() => new Set([...takenNames(project), ...project.components.flatMap((c) => [c.attributes?.job_name, c.attributes?.schedule_name, c.attributes?.sensor_name].filter(Boolean).map(String))]), [project]);
  const [name, setName] = useState(() => job ?? freeName('my_pipeline', taken));
  const [about, setAbout] = useState(String(was?.attributes?.description ?? ''));
  const [keys, setKeys] = useState<string[]>(() => (was ? (was.attributes?.asset_keys ?? []).map(String) : first));
  const [starts, setStarts] = useState<Start[]>(() => (startWith ? [fresh(startWith)] : []));
  const [gone, setGone] = useState<string[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const steps = useMemo(() => runnableSteps(project), [project]);
  const kept = had.filter((c) => !gone.includes(c.id));
  const id = job ?? toId(name);
  const says = (c: (typeof had)[number]) => { const s = startOf(c); return s ? sayStart(s) : { title: scheduleName(c.id), detail: '' }; };
  const missing = !id ? 'Give it a name.' : !job && taken.has(id) ? 'Something in this project has this name already.'
    : !keys.length ? 'Pick at least one step.' : starts.map((s) => whatIsWrong(s, keys)).find(Boolean)
      ?? kept.map((c) => { const s = startOf(c); return s?.kind === 'after' ? whatIsWrong(s, keys) : null; }).find(Boolean) ?? null;
  const toggle = (key: string) => setKeys((all) => (all.includes(key) ? all.filter((k) => k !== key) : [...all, key]));
  const change = (i: number, next: Start) => setStarts((all) => all.map((s, n) => (n === i ? next : s)));

  const save = async () => {
    if (missing || saving) return;
    setSaving('Saving…'); setProblem(null);
    try {
      // New ways to start go first: they all go in or none do, and nothing else has changed yet if they don't.
      const items = was ? startItems(id, starts, taken) : pipelineItems(id, about, keys, starts, taken);
      if (items.length) {
        const done = await installBatch(project.id, items, setSaving);
        const failed = done.results.find((r) => !r.ok);
        if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
        if (done.project) useProjectStore.getState().setCurrentProject(done.project);
        // They are in the project now, so trying again after a problem below doesn't add them twice.
        if (was) setStarts([]);
      }
      if (was) {
        await api.patch(`/templates/component-instance/${was.id}/attributes`, { project_id: project.id, attributes: { asset_keys: keys, description: about.trim() } });
        for (const c of had.filter((x) => gone.includes(x.id))) await projectsApi.deleteComponentInstance(project.id, c.id, { refresh: false, cascade: false });
      }
      if (!items.length || was) await useProjectStore.getState().loadProject(project.id);
      for (const key of ['primitives', 'definitions', 'automations']) void queryClient.invalidateQueries({ queryKey: [key] });
      notify.success(was ? `Saved "${pipelineName(id)}".` : `Added "${pipelineName(id)}". ${starts.length ? 'It starts by itself while Dagster is running.' : 'Press play to run it.'}`);
      onDone();
    } catch (e: any) {
      const f = friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
      setSaving(null);
    }
  };

  return (
    <div className="flex h-full flex-col bg-gray-50">
      <fieldset disabled={!!saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="space-y-4 px-8 py-6">
          <BackButton to="Schedules & triggers" onClick={onDone} />
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{job ? pipelineName(job) : 'New pipeline'}</h2>
            <p className="text-sm text-gray-500">Pick the steps that run together, then say what starts them.</p>
          </div>
          <div className="sticky top-2 z-10 rounded-lg shadow-sm">
          <Part title="What it does">
            {keys.length ? <PipelinePicture project={project} shown={{ keys, starts: [...kept.map(says), ...starts.map(sayStart)] }} onPick={toggle} tallest={240} />
              : <p className="rounded-md border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">Pick a step below and it is drawn here.</p>}
            {keys.length > 0 && <p className="text-xs text-gray-500">Click a dashed box to add that step, or a solid one to take it out.</p>}
          </Part>
          </div>
          <div className="grid items-start gap-4 xl:grid-cols-2">
            <Part title="Steps">
              <StepPicker assets={steps} picked={asPicked(keys)} onChange={(next) => setKeys(asKeys(next))} />
              <p className="text-xs text-gray-600">{keys.length ? `${keys.length} picked.` : 'Nothing picked yet.'}</p>
            </Part>
            <div className="space-y-4">
              <Part title="What starts it">
                {!kept.length && !starts.length && <p className="text-sm text-gray-500">Nothing yet, so it only runs when you press play. Add as many as you like.</p>}
                {kept.map((c) => { const s = says(c); return (
                  <div key={c.id} className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-900">
                    <span className="min-w-0 flex-1 truncate">{s.title} <span className="text-gray-500">{s.detail}</span></span>
                    <Remove what={s.title} onClick={() => setGone((g) => [...g, c.id])} />
                  </div>
                ); })}
                {starts.map((s, i) => (
                  <div key={i} role="group" aria-label={WAYS.find((w) => w.kind === s.kind)!.label} className="space-y-3 rounded-md border border-gray-200 p-3">
                    <div className="flex items-center justify-between text-sm font-medium text-gray-900">{WAYS.find((w) => w.kind === s.kind)!.label}<Remove what={sayStart(s).title} onClick={() => setStarts((all) => all.filter((_, n) => n !== i))} /></div>
                    {s.kind === 'time' && <WhenPicker when={s.when} setWhen={(next) => change(i, { ...s, when: next(s.when) })} timezone={s.timezone} setTimezone={(timezone) => change(i, { ...s, timezone })} />}
                    {s.kind === 'files' && (
                      <>
                        <div>
                          <div className="flex items-end gap-2">
                            <div className="min-w-0 flex-1"><Field label="Folder to watch"><input value={s.folder} onChange={(e) => change(i, { ...s, folder: e.target.value })} className={INPUT} /></Field></div>
                            <PathBrowseButton name="folder" kind="directory" value={s.folder} onPicked={(folder) => change(i, { ...s, folder })} />
                          </div>
                          <LocalFileNotice value={s.folder} kind="directory" />
                        </div>
                        <Field label="Which files" help="It looks every 30 seconds. Several files at once start it once.">
                          <select value={s.files} onChange={(e) => change(i, { ...s, files: e.target.value })} className={INPUT}>{FILE_KINDS.map((k) => <option key={k.label} value={k.files}>{k.label}</option>)}</select>
                        </Field>
                      </>
                    )}
                    {s.kind === 'after' && (
                      <>
                        <StepPicker label="Search the steps to wait for" height="h-36" assets={steps.filter((a) => !keys.includes(a.key))} picked={asPicked(s.steps)} onChange={(next) => change(i, { ...s, steps: asKeys(next) })} />
                        <p className="text-xs text-gray-500">It starts when any of them has made something new.</p>
                      </>
                    )}
                  </div>
                ))}
                <div className="flex flex-wrap gap-2">
                  {WAYS.map(({ kind, label, icon: Icon }) => (
                    <button key={kind} type="button" onClick={() => setStarts((all) => [...all, fresh(kind)])} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
                      <Icon className="h-3.5 w-3.5 text-gray-500" aria-hidden /> {label}
                    </button>
                  ))}
                </div>
                {onAllOptions && <button type="button" onClick={onAllOptions} className="text-xs text-gray-600 underline hover:text-gray-900">Other kinds and all settings</button>}
              </Part>
              <Part title="Name">
                {!job && <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} className={INPUT} />}
                <Field label="What it is for (optional)"><input value={about} onChange={(e) => setAbout(e.target.value)} className={INPUT} /></Field>
              </Part>
            </div>
          </div>
        </div>
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 bg-white px-8 py-4">
        {problem ? <span role="alert" className="mr-auto text-xs text-red-700">It wasn't saved. {problem}</span> : <span role="status" className="mr-auto text-xs text-gray-500">{saving ?? missing}</span>}
        <button type="button" onClick={save} disabled={!!missing || !!saving} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {job ? 'Save' : 'Add to my project'}
        </button>
      </div>
    </div>
  );
}

const Remove = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" onClick={onClick} aria-label={`Remove ${what}`} title="Remove" className="rounded p-1 text-gray-500 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
);
