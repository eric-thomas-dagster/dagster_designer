import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Clock, FolderOpen, Loader2, Pencil, Radar, Trash2, Workflow } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { resultName } from '@/lib/runResult';
import { readable, toId } from '@/lib/agentFlow';
import { freeName, takenNames } from '@/lib/documentSources';
import { friendlyError } from '@/lib/friendlyError';
import { installBatch } from '@/lib/installViaCli';
import { changedSettings, checksIn, FILE_KINDS, inPlace, pieceOf, otherStarts, pipelineItems, pipelineName, placesOf, runnableSteps, sayPiece, sayStart, settledFields, startersOf, startItems, startOf, whatIsWrong, type Start, type StartKind } from '@/lib/pipelines';
import { saveLivePipeline } from '@/lib/livePipeline';
import { SANDBOX_LOCATION } from '@/lib/quickSchedule';
import api, { authoredApi, communityTemplatesApi, projectsApi, type ComponentSchema } from '@/services/api';

import { BackButton } from './BackButton';
import { ComponentConfigModal } from './ComponentConfigModal';
import { notify } from './Notifications';
import { OtherStartPicker } from './OtherStartPicker';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { PipelinePicture } from './PipelinePicture';
import { pickId, StepPicker } from './StepPicker';
import { Field, INPUT, Part } from './TemplateForm';
import { WhenPicker } from './WhenPicker';

const localTimezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
type Simple = Exclude<StartKind, 'other'>;
const fresh = (kind: Simple): Start => (kind === 'time' ? { kind, when: { cadence: 'daily', time: '08:00', weekday: 1, cron: '0 8 * * *' }, timezone: localTimezone() }
  : kind === 'files' ? { kind, folder: '', files: '.*' } : { kind, steps: [] });
const WAYS = [{ kind: 'time', label: 'At a time', icon: Clock }, { kind: 'files', label: 'When a file arrives', icon: FolderOpen }, { kind: 'after', label: 'After another step', icon: Workflow }] as const;
const tableOf = (check: string) => check.slice(0, check.lastIndexOf(':'));
const asKeys = (picked: Set<string>) => [...picked].map((p) => p.slice(p.indexOf('::') + 2));
const asPicked = (keys: string[]) => new Set(keys.map((k) => pickId({ key: k, group: '', location: '' })));

export function suggestedName(picked: Array<{ key: string; group: string }>): string {
  const of = picked.length === 1 ? picked[0].key.split('/').pop()! : new Set(picked.map((s) => s.group)).size === 1 ? picked[0].group : '';
  return of && of !== 'default' ? `${toId(of)}_refresh` : 'my_pipeline';
}

/** Which steps run together, and what starts them, with a picture that follows along. With `job`, it changes one that is there. */
export function PipelineForm({ job, startWith, steps: first = [], onDone, onDrafted, onAllOptions }: {
  job?: string; startWith?: Simple; steps?: string[]; onDone: () => void;
  /** On Dagster+, once it is waiting to become a pull request. */
  onDrafted?: () => void;
  /** The older form, with every setting and other kinds of trigger. */
  onAllOptions?: () => void;
}) {
  const whole = useProjectStore((s) => s.currentProject)!;
  const live = !!whole.is_dagster_plus;
  // On Dagster+ a pipeline lives in one code location, so everything here is about that one.
  const { data: sandbox } = useQuery({ queryKey: ['sandbox-steps', whole.id], enabled: live, retry: false, queryFn: async () => (await authoredApi.assets(whole.id, undefined, SANDBOX_LOCATION)).asset_keys ?? [] });
  const places = useMemo(() => (live ? [...placesOf(whole), ...(sandbox?.length ? [SANDBOX_LOCATION] : [])] : []), [whole, live, sandbox]);
  const [picked, setPicked] = useState(() => String((whole.graph?.nodes as any[] | undefined)?.find((n) => n.data?.asset_key === first[0])?.data?.code_location ?? (live ? localStorage.getItem(`addComponent.location.${whole.id}`) : null) ?? ''));
  // With several to pick from, a guess would end in somebody's repository.
  const place = places.includes(picked) ? picked : places.filter((p) => p !== SANDBOX_LOCATION).length > 1 ? '' : places[0] ?? '';
  const project = useMemo(() => (live ? inPlace(whole, place, sandbox) : whole), [whole, live, place, sandbox]);
  const byPullRequest = live && place !== SANDBOX_LOCATION;
  const [on, setOn] = useState(true);
  const queryClient = useQueryClient();
  const was = job ? pieceOf(project, 'job', job) : undefined;
  /** A schedule that holds its own steps: it can't go without them, only change its time. */
  const itself = was?.attributes?.schedule_name ? was : undefined;
  const had = useMemo(() => (job ? [...(itself ? [itself] : []), ...startersOf(project, job)] : []), [project, job, itself]);
  const taken = useMemo(() => new Set([...takenNames(project), ...Object.values((whole as any).discovered_primitives ?? {}).flatMap((all) => (Array.isArray(all) ? all : []).map((p: any) => String(p.name))), ...project.components.flatMap((c) => [c.attributes?.job_name, c.attributes?.schedule_name, c.attributes?.sensor_name].filter(Boolean).map(String))]), [project, (whole as any).discovered_primitives]);
  const [typed, setName] = useState<string | null>(null);
  const [about, setAbout] = useState(String(was?.attributes?.description ?? ''));
  const [keys, setKeys] = useState<string[]>(() => (was ? (was.attributes?.asset_keys ?? []).map(String) : first));
  const [checks, setChecks] = useState<string[]>(() => (was?.attributes?.asset_check_keys ?? []).map(String));
  const allChecks = useMemo(() => (checks.length || was?.attributes?.asset_check_keys?.length ? [...new Set([...(was?.attributes?.asset_check_keys ?? []).map(String), ...checksIn(project)])] : []), [project, was]); // eslint-disable-line react-hooks/exhaustive-deps
  const onlyChecks = allChecks.length > 0 && !was?.attributes?.asset_keys?.length;
  const [starts, setStarts] = useState<Start[]>(() => (startWith ? [fresh(startWith)] : []));
  /** Ways to start that are there already, as they are being changed. One on its own is open from the start. */
  const [edits, setEdits] = useState<Record<string, Start>>(() => { const s = had.length === 1 ? startOf(had[0]) : null; return s ? { [had[0].id]: s } : {}; });
  const [gone, setGone] = useState<string[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const steps = useMemo(() => runnableSteps(project), [project]);
  // Until somebody names it, it is called after what it runs.
  const name = typed ?? job ?? freeName(suggestedName(steps.filter((s) => keys.includes(s.key))), taken);
  const { data: manifest, isError: noList } = useQuery({ queryKey: ['community-templates-manifest'], staleTime: 15 * 60_000, queryFn: () => communityTemplatesApi.manifest() });
  const others = useMemo(() => otherStarts(manifest?.components ?? []), [manifest]);
  const [choosing, setChoosing] = useState(false);
  /** The other trigger whose settings are open: a new one, or the one at `at`. */
  const [setting, setSetting] = useState<{ component_id: string; at?: number | string } | null>(null);
  const set = setting && others.find((o) => o.component_id === setting.component_id);
  // Nothing of it is on this computer, so its form comes from the library.
  const { data: form, error: noForm } = useQuery({ queryKey: ['library-type', set?.component_id], enabled: live && !!set, staleTime: 15 * 60_000, queryFn: () => authoredApi.libraryType(whole.id, set!.component_id) });
  const label = (s: Start) => WAYS.find((w) => w.kind === s.kind)?.label ?? sayStart(s).title;
  const kept = had.filter((c) => !gone.includes(c.id));
  const id = job ?? toId(name);
  type Had = (typeof had)[number];
  const says = (c: Had) => (edits[c.id] ? sayStart(edits[c.id]) : sayPiece(c, manifest?.components));
  /** What a way to start is set to now, when this form can change it. */
  const editable = (c: Had): Start | null => {
    const known = startOf(c);
    if (known) return known;
    const other = others.find((o) => o.component_type.split('.').pop() === c.component_type.split('.').pop());
    return other ? { kind: 'other', component_id: other.component_id, title: other.title, attributes: c.attributes ?? {} } : null;
  };
  const missing = live && !place ? (places.length ? 'Pick which project it goes in.' : 'Nothing in this deployment can be run.') : !id ? 'Give it a name.' : !job && taken.has(id) ? 'Something in this project has this name already.'
    : !keys.length && !checks.length ? (onlyChecks ? 'Pick at least one check.' : 'Pick at least one step.') : starts.map((s) => whatIsWrong(s, keys)).find(Boolean)
      ?? kept.map((c) => { const s = edits[c.id] ?? startOf(c); return s && (edits[c.id] || s.kind === 'after') ? whatIsWrong(s, keys) : null; }).find(Boolean) ?? null;
  const toggle = (key: string) => setKeys((all) => (all.includes(key) ? all.filter((k) => k !== key) : [...all, key]));
  const change = (i: number, next: Start) => setStarts((all) => all.map((s, n) => (n === i ? next : s)));

  const save = async () => {
    if (missing || saving) return;
    setSaving('Saving…'); setProblem(null);
    try {
      // New ways to start go first: they all go in or none do, and nothing else has changed yet if they don't.
      const items = was ? startItems(id, starts, taken) : pipelineItems(id, about, keys, starts, taken);
      if (live) {
        const where = await saveLivePipeline({ projectId: whole.id, deployment: whole.dagster_plus_deployment, place, title: pipelineName(id), items, on, say: setSaving });
        notify.success(where === 'draft' ? `Saved "${pipelineName(id)}" as a draft. Open its pull request when it looks right.` : `Added "${pipelineName(id)}" to your sandbox.`);
        if (where === 'draft') onDrafted?.(); else void useProjectStore.getState().loadProject(whole.id);
        onDone();
        return;
      }
      if (items.length) {
        const done = await installBatch(project.id, items, setSaving);
        const failed = done.results.find((r) => !r.ok);
        if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
        if (done.project) useProjectStore.getState().setCurrentProject(done.project);
        // They are in the project now, so trying again after a problem below doesn't add them twice.
        if (was) setStarts([]);
      }
      if (was) {
        const patch = async (step: string, attributes: Record<string, unknown>, remove: string[] = []) => {
          if (Object.keys(attributes).length || remove.length) await api.patch(`/templates/component-instance/${step}/attributes`, { project_id: project.id, attributes, remove });
        };
        const same = (a: string[], b: unknown) => JSON.stringify(a) === JSON.stringify(b ?? []);
        // What a schedule runs and when it runs are one piece: saved together, so it never runs the new steps at the old time.
        const time = itself && edits[itself.id] ? changedSettings(itself, edits[itself.id]).attributes : {};
        await patch(was.id, { ...time, ...(!same(keys, was.attributes?.asset_keys) && { asset_keys: keys }), ...(!same(checks, was.attributes?.asset_check_keys) && { asset_check_keys: checks }),
          ...(about.trim() !== String(was.attributes?.description ?? '') && { description: about.trim() }) });
        for (const c of kept.filter((x) => x.id !== itself?.id && edits[x.id])) { const to = changedSettings(c, edits[c.id]); await patch(c.id, to.attributes, to.remove); }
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

  const before = setting?.at === undefined ? undefined : typeof setting.at === 'string' ? edits[setting.at] ?? editable(had.find((c) => c.id === setting.at)!) : starts[setting.at];
  /** The settings of one way to start. `at` is its place in the list, or the id of one that is there already. */
  const editor = (s: Start, set: (next: Start) => void, at: number | string) => (
    <>
      {s.kind === 'time' && <WhenPicker when={s.when} setWhen={(next) => set({ ...s, when: next(s.when) })} timezone={s.timezone} setTimezone={(timezone) => set({ ...s, timezone })} />}
      {s.kind === 'files' && (
        <>
          <div>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1"><Field label="Folder to watch"><input value={s.folder} onChange={(e) => set({ ...s, folder: e.target.value })} className={INPUT} /></Field></div>
              <PathBrowseButton name="folder" kind="directory" value={s.folder} onPicked={(folder) => set({ ...s, folder })} />
            </div>
            <LocalFileNotice value={s.folder} kind="directory" />
          </div>
          <Field label="Which files" help="It looks every 30 seconds. Several files at once start it once.">
            <select value={s.files} onChange={(e) => set({ ...s, files: e.target.value })} className={INPUT}>{!FILE_KINDS.some((k) => k.files === s.files) && <option value={s.files}>The kinds it was set up for</option>}{FILE_KINDS.map((k) => <option key={k.label} value={k.files}>{k.label}</option>)}</select>
          </Field>
        </>
      )}
      {s.kind === 'other' && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="min-w-0 truncate text-gray-600">{sayStart(s).detail || 'Its settings are filled in.'}</span>
          <button type="button" onClick={() => setSetting({ component_id: s.component_id, at })} className="inline-flex flex-shrink-0 items-center gap-1 text-xs text-gray-600 underline hover:text-gray-900"><Pencil className="h-3 w-3" aria-hidden /> Change its settings</button>
        </div>
      )}
      {s.kind === 'after' && (
        <>
          <StepPicker label="Search the steps to wait for" height="h-36" assets={steps.filter((a) => !keys.includes(a.key))} picked={asPicked(s.steps)} onChange={(next) => set({ ...s, steps: asKeys(next) })} />
          <p className="text-xs text-gray-500">It starts when any of them has made something new.</p>
        </>
      )}
    </>
  );
  return (
    <div className="flex h-full flex-col bg-gray-50">
      {set && live && !form && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40"><div role="status" className="flex items-center gap-2 rounded-md bg-white px-4 py-3 text-sm text-gray-700">
          {noForm ? <>Its form couldn't be loaded. <button type="button" onClick={() => setSetting(null)} className="text-primary underline">Close</button></> : <><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Opening the form…</>}
        </div></div>
      )}
      {set && (!live || form) && (
        <ComponentConfigModal key={`${set.component_id}:${setting!.at}`} component={null} componentType={form?.type ?? set.component_type} mode={live ? 'draft' : undefined} forPullRequest={byPullRequest}
          schemaOverride={live && form ? { id: form.type, name: set.title, module: '', type: form.type, icon: '', description: set.about, category: 'sensor', attributes: {}, schema: form.schema } as unknown as ComponentSchema : undefined}
          availableAssetsOverride={live ? steps.map((s) => s.key) : undefined}
          initialAttributes={before?.kind === 'other' ? before.attributes : undefined}
          settled={settledFields(set.component_id)} onSave={() => {}} onClose={() => setSetting(null)}
          onKeep={(attributes) => {
            const next: Start = { kind: 'other', component_id: set.component_id, title: set.title, attributes };
            const at = setting!.at;
            if (at === undefined) setStarts((all) => [...all, next]); else if (typeof at === 'string') setEdits((all) => ({ ...all, [at]: next })); else change(at, next);
            setSetting(null);
          }} />
      )}
      <fieldset disabled={!!saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="space-y-4 px-8 py-6">
          <BackButton to="Schedules & triggers" onClick={onDone} />
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{job ? pipelineName(job) : 'New pipeline'}</h2>
            <p className="text-sm text-gray-500">{onlyChecks ? 'Which checks run together, and when.' : 'Pick the steps that run together, then say what starts them.'}</p>
          </div>
          {live && places.length > 1 && (
            <div className="max-w-md"><Field label="Which project" help="Its steps and what starts them live in one code location.">
              <select value={place} onChange={(e) => { setPicked(e.target.value); localStorage.setItem(`addComponent.location.${whole.id}`, e.target.value); setKeys([]); setStarts((all) => all.filter((s) => s.kind !== 'after')); }} className={INPUT}>
                {!place && <option value="">Choose…</option>}
                {places.map((p) => <option key={p} value={p}>{p === SANDBOX_LOCATION ? 'Sandbox on this computer' : p}</option>)}
              </select>
            </Field></div>
          )}
          <div className="sticky top-2 z-10 rounded-lg shadow-sm">
          <Part title="What it does">
            {keys.length || checks.length ? <PipelinePicture project={project} shown={{ keys: [...new Set([...keys, ...checks.map(tableOf)])], starts: [...kept.map(says), ...starts.map(sayStart)] }} onPick={onlyChecks ? undefined : toggle} tallest={240} />
              : <p className="rounded-md border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">Pick a step below and it is drawn here.</p>}
            {keys.length > 0 && <p className="text-xs text-gray-500">Click a dashed box to add that step, or a solid one to take it out.</p>}
          </Part>
          </div>
          <div className="grid items-start gap-4 xl:grid-cols-2">
            {allChecks.length > 0 && (
              <Part title="Checks">
                <div className="max-h-96 space-y-3 overflow-y-auto">
                  {[...new Set(allChecks.map(tableOf))].map((table) => (
                    <fieldset key={table}>
                      <legend className="mb-1 text-sm font-medium text-gray-900">{resultName(table)}</legend>
                      {allChecks.filter((k) => tableOf(k) === table).map((k) => (
                        <label key={k} className="flex items-center gap-2 py-0.5 text-sm text-gray-700">
                          <input type="checkbox" checked={checks.includes(k)} onChange={() => setChecks((all) => (all.includes(k) ? all.filter((x) => x !== k) : [...all, k]))} /> {readable(k.slice(k.lastIndexOf(':') + 1))}
                        </label>
                      ))}
                    </fieldset>
                  ))}
                </div>
                <p className="text-xs text-gray-600">{checks.length ? `${checks.length} picked.` : 'Nothing picked yet.'} New checks are made in Monitors.</p>
              </Part>
            )}
            {!onlyChecks && <Part title="Steps">
              <StepPicker assets={steps} picked={asPicked(keys)} onChange={(next) => setKeys(asKeys(next))} />
              <p className="text-xs text-gray-600">{keys.length ? `${keys.length} picked.` : 'Nothing picked yet.'}</p>
            </Part>}
            <div className="space-y-4">
              <Part title="What starts it">
                {!kept.length && !starts.length && <p className="text-sm text-gray-500">Nothing yet, so it only runs when you press play. Add as many as you like.</p>}
                {kept.map((c) => {
                  const s = says(c); const now = editable(c); const open = edits[c.id];
                  return (
                    <div key={c.id} role="group" aria-label={s.title} className="space-y-3 rounded-md border border-gray-200 px-3 py-2">
                      <div className="flex items-center gap-1 text-sm text-gray-900">
                        <span className="min-w-0 flex-1 truncate">{s.title} <span className="text-gray-500">{s.detail}</span></span>
                        {now && (!open || open.kind === 'other') && (
                          <button type="button" aria-label={`Change ${s.title}`} title="Change" onClick={() => (now.kind === 'other' ? setSetting({ component_id: now.component_id, at: c.id }) : setEdits((all) => ({ ...all, [c.id]: now })))} className="rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900"><Pencil className="h-4 w-4" /></button>
                        )}
                        {c.id !== itself?.id && <Remove what={s.title} onClick={() => setGone((g) => [...g, c.id])} />}
                      </div>
                      {open && open.kind !== 'other' && editor(open, (next) => setEdits((all) => ({ ...all, [c.id]: next })), c.id)}
                    </div>
                  );
                })}
                {starts.map((s, i) => (
                  <div key={i} role="group" aria-label={label(s)} className="space-y-3 rounded-md border border-gray-200 p-3">
                    <div className="flex items-center justify-between text-sm font-medium text-gray-900">{label(s)}<Remove what={sayStart(s).title} onClick={() => setStarts((all) => all.filter((_, n) => n !== i))} /></div>
                    {editor(s, (next) => change(i, next), i)}
                  </div>
                ))}
                <div className="flex flex-wrap gap-2">
                  {/* A folder on this computer is nothing Dagster+ can look in. */}
                  {WAYS.filter((w) => !byPullRequest || w.kind !== 'files').map(({ kind, label, icon: Icon }) => (
                    <button key={kind} type="button" onClick={() => setStarts((all) => [...all, fresh(kind)])} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
                      <Icon className="h-3.5 w-3.5 text-gray-500" aria-hidden /> {label}
                    </button>
                  ))}
                  <button type="button" aria-expanded={choosing} onClick={() => setChoosing((c) => !c)} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
                    <Radar className="h-3.5 w-3.5 text-gray-500" aria-hidden /> When something else happens
                  </button>
                </div>
                {choosing && <OtherStartPicker kinds={others} failed={noList} onPick={(o) => { setChoosing(false); setSetting({ component_id: o.component_id }); }} />}
                {live && starts.length > 0 && <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> Turn it on as soon as it is live</label>}
                {onAllOptions && <button type="button" onClick={onAllOptions} className="text-xs text-gray-600 underline hover:text-gray-900">Use the form with every setting</button>}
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
        {problem ? <span role="alert" className="mr-auto text-xs text-red-700">It wasn't saved. {problem}</span> : <span role="status" className="mr-auto text-xs text-gray-500">{saving ?? missing ?? (byPullRequest ? "Dagster+ doesn't change yet: this becomes a pull request, and goes live when that is merged." : null)}</span>}
        <button type="button" onClick={save} disabled={!!missing || !!saving} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {job ? 'Save' : !live ? 'Add to my project' : byPullRequest ? 'Save as a draft' : 'Add to the sandbox'}
        </button>
      </div>
    </div>
  );
}

const Remove = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" onClick={onClick} aria-label={`Remove ${what}`} title="Remove" className="rounded p-1 text-gray-500 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
);
