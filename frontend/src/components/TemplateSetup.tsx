import { useLivePlace } from '@/lib/livePlace';
import { useMemo, useState } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { toId } from '@/lib/agentFlow';
import { isOlder } from '@/lib/agentLookups';
import { useLibraryVersion } from '@/lib/libraryVersion';
import { freeName, takenNames } from '@/lib/documentSources';
import {
  accountOf, buildNarrated, buildShorts, LENGTHS, listenerFor, LISTENERS, MISTRAL_SINCE, narratedProblem, openAiKeyOf, SCENE_SECONDS, SHAPES, shortsProblem, VIDEO_TYPES, VOICES,
  type Listener, type NarratedForm, type ShortsForm, type Template,
} from '@/lib/templates';
import { firstModel, ModelFields, type ModelChoice } from './KnowledgeFields';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';
import { Choice, Field, FolderField, INPUT, Part, TemplateFrame, Tick } from './TemplateForm';

const IDEAS = ['The funniest moments', 'Useful tips that stand on their own', 'Strong opinions', 'The best questions and answers'];

/** A template opened to be filled in. Adds all its steps in one go. */
export function TemplateSetup({ template, onBack, onShowOnMap }: { template: Template; onBack: () => void; onShowOnMap: () => void }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const at = useLivePlace();
  const components = project.components;
  const taken = useMemo(() => takenNames(project), [project]);
  const free = (wanted: string) => freeName(wanted, new Set([...taken].flatMap((t) => [t, t.replace(/_[^_]+$/, '')])));
  const isShorts = template.id === 'shorts';
  const [name, setName] = useState(() => free(isShorts ? 'shorts' : 'story'));
  const claude = useClaudeHere();
  const [ownModel, setModel] = useState<ModelChoice | null>(null);
  const model = useMemo(() => ownModel ?? firstModel(components, claude.ready), [ownModel, components, claude.ready]);
  const [shortsForm, setShorts] = useState<ShortsForm>(() => ({
    from: 'file', path: '', type: 'mp4', lookingFor: '', count: 3, length: 1, shape: '9:16', fit: 'fill', captions: true, title: false, outputDir: 'shorts',
    model: firstModel(components), listener: 'local', speechKey: '',
  }));
  const shorts = { ...shortsForm, model };
  /** Who listens, once picked by hand. Until then it follows the AI that picks the moments. */
  const [listener, setListener] = useState<Listener | null>(null);
  const { data: library } = useLibraryVersion(project.id);
  const mistralReady = !!library?.installed && !isOlder(library.installed, MISTRAL_SINCE);
  const [storyForm, setStory] = useState<NarratedForm>(() => ({
    from: 'text', text: '', step: '', style: '', scenes: 4, shape: '9:16', voice: 'nova', outputDir: 'story',
    model: firstModel(components), footageKey: 'GEMINI_API_KEY', speechKey: 'OPENAI_API_KEY',
  }));

  const story = { ...storyForm, model };
  const sameKey = openAiKeyOf(components, model);
  const speechKey = sameKey ?? story.speechKey;
  const listens = listener ?? listenerFor(shorts.model);
  const ownKey = listens === shorts.model.provider ? accountOf(components, shorts.model).api_key_env_var : undefined;
  const listenKey = listens === 'local' ? '' : ownKey ?? (shorts.speechKey || LISTENERS[listens].key);
  const shortsNow: ShortsForm = { ...shorts, listener: listens, speechKey: listenKey };
  const id = toId(name);
  const items = id ? (isShorts ? buildShorts(shortsNow, id, components) : buildNarrated({ ...story, speechKey }, id)) : [];
  const elsewhere = at.live && !isShorts && story.from === 'step' && !!story.step && !at.seen?.graph.nodes.some((n: any) => String(n.data?.asset_key || n.id) === story.step);
  const missing = !id ? 'Give it a name.'
    : elsewhere ? `"${story.step}" isn't in the chosen project. Pick it again.`
    : items.some((i) => taken.has(i.instance_name)) ? 'Something in this project has this name already.'
      : isShorts ? shortsProblem(shortsNow) : narratedProblem({ ...story, speechKey });

  const keyField = (label: string, service: string, value: string, set: (name: string) => void) => (
    <div role="group" aria-label={label} className="text-xs font-medium text-gray-700">{label}
      <div className="mt-1 font-normal"><SavedKeyField key={service} projectId={project.id} componentType={service} field="api_key_env_var" value={value} onChange={set} /></div>
    </div>
  );
  return (
    <TemplateFrame at={at} title={template.title} description={template.description} steps={template.steps ?? []} items={items} show={items[items.length - 1]?.instance_name ?? ''} missing={missing} onBack={onBack} onShowOnMap={onShowOnMap}
      runLabel={isShorts ? 'Make the shorts now' : 'Make the video now'} doneTitle={isShorts ? 'Your shorts are ready' : 'Your video is ready'}>
      {isShorts
        ? <ShortsFields form={shorts} set={(c) => setShorts((f) => ({ ...f, ...c }))} />
        : <NarratedFields form={story} set={(c) => setStory((f) => ({ ...f, ...c }))} assets={(at.seen ?? project).graph.nodes.filter((n: any) => n.node_kind === 'asset' || n.type === 'asset').map((n: any) => String(n.data?.asset_key || n.id))} projectId={project.id} />}
      <Part title={isShorts ? 'AI that picks the moments' : 'AI that writes the script'}>
        <ModelFields value={model} onChange={setModel} claude />
        {!isShorts && !sameKey && keyField('OpenAI key, for the voice', 'openai', speechKey, (k) => setStory((f) => ({ ...f, speechKey: k })))}
      </Part>
      {isShorts && (
        <Part title="Who writes down what is said">
          <Field label="Listens to the video"><select value={listens} onChange={(e) => { setListener(e.target.value as Listener); setShorts((f) => ({ ...f, speechKey: '' })); }} className={INPUT}>
            {(Object.keys(LISTENERS) as Listener[]).map((k) => <option key={k} value={k} disabled={k === 'mistral' && !mistralReady}>{LISTENERS[k].label}{k === 'mistral' && !mistralReady ? ' (needs a newer library)' : ''}</option>)}
          </select></Field>
          <p className="text-xs text-gray-600">{LISTENERS[listens].note}</p>
          {listens !== 'local' && !ownKey && keyField(`${LISTENERS[listens].label} key`, listens, listenKey, (k) => setShorts((f) => ({ ...f, speechKey: k })))}
        </Part>
      )}
      <Part title="Name">
        <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} className={INPUT} />
      </Part>
    </TemplateFrame>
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
