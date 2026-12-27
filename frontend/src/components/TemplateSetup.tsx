import { useMemo, useState } from 'react';
import { ArrowLeft, Check, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { toId } from '@/lib/agentFlow';
import { ADDING_HINT } from '@/lib/addStep';
import { freeName, takenNames } from '@/lib/documentSources';
import { friendlyError } from '@/lib/friendlyError';
import { installBatch } from '@/lib/installViaCli';
import { openRunResult } from '@/lib/runResult';
import {
  buildNarrated, buildShorts, LENGTHS, narratedProblem, openAiKeyOf, SCENE_SECONDS, SHAPES, shortsProblem, VIDEO_TYPES, VOICES,
  type NarratedForm, type ShortsForm, type Template,
} from '@/lib/templates';
import { projectsApi } from '@/services/api';
import { firstModel, ModelFields } from './KnowledgeFields';
import { notify } from './Notifications';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';
import { Steps } from './TemplatesPage';

const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm font-normal text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500';
const IDEAS = ['The funniest moments', 'Useful tips that stand on their own', 'Strong opinions', 'The best questions and answers'];

const Field = ({ label, children, help }: { label: string; children: React.ReactNode; help?: string }) => (
  <div>
    <label className="block space-y-1 text-xs font-medium text-gray-700"><span className="block">{label}</span>{children}</label>
    {help && <p className="mt-1 text-xs text-gray-500">{help}</p>}
  </div>
);
const Part = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section aria-label={title} className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
    <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
    {children}
  </section>
);
const Choice = ({ on, onPick, children }: { on: boolean; onPick: () => void; children: React.ReactNode }) => (
  <button type="button" aria-pressed={on} onClick={onPick} className={`rounded-md border px-3 py-1.5 text-sm ${on ? 'border-primary bg-primary/10 text-primary' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>{children}</button>
);
const Tick = ({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) => (
  <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> {children}</label>
);

/** A template opened to be filled in. Adds all its steps in one go. */
export function TemplateSetup({ template, onBack, onShowOnMap }: { template: Template; onBack: () => void; onShowOnMap: () => void }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const components = project.components;
  const taken = useMemo(() => takenNames(project), [project]);
  const free = (wanted: string) => freeName(wanted, new Set([...taken].flatMap((t) => [t, t.replace(/_[^_]+$/, '')])));
  const isShorts = template.id === 'shorts';
  const [name, setName] = useState(() => free(isShorts ? 'shorts' : 'story'));
  const [shorts, setShorts] = useState<ShortsForm>(() => ({
    from: 'file', path: '', type: 'mp4', lookingFor: '', count: 3, length: 1, shape: '9:16', fit: 'fill', captions: true, title: false, outputDir: 'shorts',
    model: firstModel(components), speechKey: 'OPENAI_API_KEY',
  }));
  const [story, setStory] = useState<NarratedForm>(() => ({
    from: 'text', text: '', step: '', style: '', scenes: 4, shape: '9:16', voice: 'nova', outputDir: 'story',
    model: firstModel(components), footageKey: 'GEMINI_API_KEY', speechKey: 'OPENAI_API_KEY',
  }));
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const model = isShorts ? shorts.model : story.model;
  const sameKey = openAiKeyOf(components, model);
  const speechKey = sameKey ?? (isShorts ? shorts.speechKey : story.speechKey);
  const id = toId(name);
  const items = id ? (isShorts ? buildShorts({ ...shorts, speechKey }, id, components) : buildNarrated({ ...story, speechKey }, id)) : [];
  const missing = !id ? 'Give it a name.'
    : !saving && items.some((i) => taken.has(i.instance_name)) ? 'Something in this project has this name already.'
      : isShorts ? shortsProblem({ ...shorts, speechKey }) : narratedProblem({ ...story, speechKey });

  const runNow = async () => {
    const keys = items.map((i) => i.instance_name);
    try {
      const r = await projectsApi.materialize(project.id, keys);
      if (!r.success) throw new Error(r.message || r.stderr);
      openRunResult([keys[keys.length - 1]], { title: isShorts ? 'Your shorts are ready' : 'Your video is ready', popup: true });
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      notify.error(`It didn't finish. ${[f.summary, f.hint].filter(Boolean).join(' ')}`);
    }
  };
  const add = async () => {
    if (missing || saving) return;
    setSaving('Getting ready…');
    setProblem(null);
    try {
      const done = await installBatch(project.id, items, setSaving);
      const failed = done.results.find((r) => !r.ok);
      if (done.rolled_back || failed) throw new Error(done.error || failed?.error || done.validation_error || "Dagster couldn't load it.");
      if (done.project) useProjectStore.getState().setCurrentProject(done.project);
      else await useProjectStore.getState().loadProject(project.id);
      if (done.warnings.length) notify.problem(done.warnings.join('\n'), { title: 'Added, but not ready to run', kind: 'warning' });
      else notify.success(`Added ${items.length} steps.`, { durationMs: 20_000, action: { label: isShorts ? 'Make the shorts now' : 'Make the video now', onClick: () => void runNow() } });
      onShowOnMap();
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
      setSaving(null);
    }
  };

  const speech = (label: string, set: (name: string) => void) => !sameKey && (
    <div role="group" aria-label={label} className="text-xs font-medium text-gray-700">{label}
      <div className="mt-1 font-normal"><SavedKeyField projectId={project.id} componentType="openai" field="api_key_env_var" value={speechKey} onChange={set} /></div>
    </div>
  );
  return (
    <div className="flex h-full flex-col bg-gray-50">
      <fieldset disabled={!!saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="max-w-3xl space-y-4 px-8 py-6">
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1 text-xs text-gray-600 hover:text-gray-900"><ArrowLeft className="h-3.5 w-3.5" /> All templates</button>
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{template.title}</h2>
            <p className="text-sm text-gray-500">{template.description}</p>
            <Steps steps={template.steps ?? []} />
          </div>
          {isShorts
            ? <ShortsFields form={shorts} set={(c) => setShorts((f) => ({ ...f, ...c }))} />
            : <NarratedFields form={story} set={(c) => setStory((f) => ({ ...f, ...c }))} assets={project.graph.nodes.filter((n: any) => n.node_kind === 'asset' || n.type === 'asset').map((n: any) => String(n.data?.asset_key || n.id))} projectId={project.id} />}
          <Part title={isShorts ? 'AI that picks the moments' : 'AI that writes the script'}>
            <ModelFields value={model} onChange={(m) => (isShorts ? setShorts((f) => ({ ...f, model: m })) : setStory((f) => ({ ...f, model: m })))} />
            {speech(isShorts ? 'OpenAI key, to write down what is said' : 'OpenAI key, for the voice', (k) => (isShorts ? setShorts((f) => ({ ...f, speechKey: k })) : setStory((f) => ({ ...f, speechKey: k }))))}
          </Part>
          <Part title="Name">
            <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} className={INPUT} />
          </Part>
        </div>
      </fieldset>
      <div className="flex items-center justify-end gap-3 border-t border-gray-200 bg-white px-8 py-4">
        {problem ? <span role="alert" className="mr-auto text-xs text-red-700">It wasn't added. {problem}</span>
          : <span role="status" className="mr-auto text-xs text-gray-500">{saving ? `${saving} ${ADDING_HINT}` : missing}</span>}
        <button type="button" onClick={add} disabled={!!missing || !!saving} className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
          {saving ? <><Loader2 className="h-4 w-4 animate-spin" /> Adding…</> : <><Check className="h-4 w-4" /> Add to my project</>}
        </button>
      </div>
    </div>
  );
}

function FolderField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1"><Field label={label}><input value={value} onChange={(e) => onChange(e.target.value)} className={INPUT} /></Field></div>
        <PathBrowseButton name="folder" kind="directory" value={value} onPicked={onChange} />
      </div>
      <p className="mt-1 text-xs text-gray-500">A name on its own is a folder in this project.</p>
    </div>
  );
}

function ShortsFields({ form, set }: { form: ShortsForm; set: (change: Partial<ShortsForm>) => void }) {
  return (
    <>
      <Part title="Your videos">
        <div className="flex gap-2">
          <Choice on={form.from === 'file'} onPick={() => form.from !== 'file' && set({ from: 'file', path: '' })}>One video</Choice>
          <Choice on={form.from === 'folder'} onPick={() => form.from !== 'folder' && set({ from: 'folder', path: '' })}>Every video in a folder</Choice>
        </div>
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1"><Field label={form.from === 'file' ? 'Video' : 'Folder'}><input value={form.path} onChange={(e) => set({ path: e.target.value })} className={INPUT} /></Field></div>
          <PathBrowseButton key={form.from} name="video" kind={form.from === 'file' ? 'file' : 'directory'} value={form.path} onPicked={(path) => set({ path })} />
          {form.from === 'folder' && (
            <div className="w-28"><Field label="Kind of file"><select value={form.type} onChange={(e) => set({ type: e.target.value })} className={INPUT}>{VIDEO_TYPES.map((t) => <option key={t} value={t}>.{t}</option>)}</select></Field></div>
          )}
        </div>
        <LocalFileNotice value={form.path} kind={form.from === 'file' ? 'file' : 'directory'} />
      </Part>
      <Part title="What to look for">
        <Field label="In your own words" help="Leave it empty for the moments that stand best on their own.">
          <textarea rows={3} value={form.lookingFor} onChange={(e) => set({ lookingFor: e.target.value })} placeholder="For example: short tips for beginners. Skip the introductions and anything about prices." className={INPUT} />
        </Field>
        <div className="flex flex-wrap gap-2">
          {IDEAS.map((idea) => <button key={idea} type="button" onClick={() => set({ lookingFor: idea })} className="rounded-full border border-gray-200 px-2.5 py-0.5 text-xs text-gray-600 hover:border-primary hover:text-primary">{idea}</button>)}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Shorts from each video"><input type="number" min={1} max={20} value={form.count} onChange={(e) => set({ count: Math.min(20, Math.max(1, Math.round(Number(e.target.value)) || 1)) })} className={INPUT} /></Field>
          <Field label="How long"><select value={form.length} onChange={(e) => set({ length: Number(e.target.value) })} className={INPUT}>{LENGTHS.map(([a, b], i) => <option key={a} value={i}>{a} to {b} seconds</option>)}</select></Field>
        </div>
      </Part>
      <Part title="How they look">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Shape"><select value={form.shape} onChange={(e) => set({ shape: e.target.value })} className={INPUT}>{SHAPES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></Field>
          <Field label="When the video has another shape"><select value={form.fit} onChange={(e) => set({ fit: e.target.value as ShortsForm['fit'] })} className={INPUT}>
            <option value="fill">Fill the frame and cut the sides (best for people)</option>
            <option value="whole">Show all of it over a blurred background (best for screens)</option>
          </select></Field>
        </div>
        <Tick on={form.captions} onChange={(captions) => set({ captions })}>Show the words as they are said</Tick>
        <Tick on={form.title} onChange={(title) => set({ title })}>Show a title for the first 3 seconds (AI writes it)</Tick>
        <FolderField label="Save them in" value={form.outputDir} onChange={(outputDir) => set({ outputDir })} />
      </Part>
    </>
  );
}

function NarratedFields({ form, set, assets, projectId }: { form: NarratedForm; set: (change: Partial<NarratedForm>) => void; assets: string[]; projectId: string }) {
  return (
    <>
      <Part title="What it is about">
        <div className="flex gap-2">
          <Choice on={form.from === 'text'} onPick={() => set({ from: 'text' })}>My own text</Choice>
          <Choice on={form.from === 'step'} onPick={() => set({ from: 'step', step: form.step || assets[0] || '' })}>Something in this project</Choice>
        </div>
        {form.from === 'text'
          ? <Field label="Text"><textarea rows={5} value={form.text} onChange={(e) => set({ text: e.target.value })} placeholder="Notes, an announcement, an article…" className={INPUT} /></Field>
          : assets.length ? <Field label="Table or file to read" help="Each run makes a new video from what is in it then, like the news of the week."><select value={form.step} onChange={(e) => set({ step: e.target.value })} className={INPUT}>{assets.map((a) => <option key={a}>{a}</option>)}</select></Field>
            : <p className="text-sm text-gray-500">There is nothing in this project to read yet. Add your data first, or use your own text.</p>}
        <Field label="How it should be (optional)"><input value={form.style} onChange={(e) => set({ style: e.target.value })} placeholder="For example: upbeat, for customers, pick only the biggest news" className={INPUT} /></Field>
      </Part>
      <Part title="How it looks and sounds">
        <div className="grid grid-cols-3 gap-3">
          <Field label="Scenes"><input type="number" min={1} max={10} value={form.scenes} onChange={(e) => set({ scenes: Math.min(10, Math.max(1, Math.round(Number(e.target.value)) || 1)) })} className={INPUT} /></Field>
          <Field label="Shape"><select value={form.shape} onChange={(e) => set({ shape: e.target.value })} className={INPUT}>{SHAPES.filter((s) => s.value === '9:16' || s.value === '16:9').map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></Field>
          <Field label="Voice"><select value={form.voice} onChange={(e) => set({ voice: e.target.value })} className={INPUT}>{VOICES.map((v) => <option key={v}>{v}</option>)}</select></Field>
        </div>
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">Each run makes {form.scenes} {form.scenes === 1 ? 'clip' : 'clips'} of {SCENE_SECONDS} seconds, and Google charges for each one. To read the script before you pay, run only the first two steps.</p>
        <div role="group" aria-label="Google Gemini key, for the footage" className="text-xs font-medium text-gray-700">Google Gemini key, for the footage
          <div className="mt-1 font-normal"><SavedKeyField projectId={projectId} componentType="gemini" field="api_key_env_var" value={form.footageKey} onChange={(footageKey) => set({ footageKey })} /></div>
        </div>
        <FolderField label="Save it in" value={form.outputDir} onChange={(outputDir) => set({ outputDir })} />
      </Part>
    </>
  );
}
