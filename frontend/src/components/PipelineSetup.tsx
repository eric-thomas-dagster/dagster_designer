import { useLivePlace } from '@/lib/livePlace';
import { useMemo, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { isOlder } from '@/lib/agentLookups';
import { BACKUP_SINCE, hasAiStep, withBackup } from '@/lib/backupModel';
import { useLibraryVersion } from '@/lib/libraryVersion';
import { asksForTable, BUCKET_SINCE, BUCKETS, canBeInBucket, fromProject, inBucket, isBucket, isFromProject, isInput, keepsFiles, projectAsset, readsBucket, storageOf, tablesOf, WATCH_SINCE } from '@/lib/templateFiles';
import { emailOf, isColor } from '@/lib/emailPreview';
import { toId } from '@/lib/agentFlow';
import { freeName, takenNames } from '@/lib/documentSources';
import {
  askedAbout, buildSchedule, buildWatch, firstAnswers, claudeCan, isPerFile, isShown, resultOf, shapeOf, usesAi, watchedPlace, wayOf, waysOf, whatIsMissing, withLayout,
  type PipelineTemplate, type TemplateField,
} from '@/lib/pipelineTemplates';
import { isLocalPath } from '@/lib/pathFields';
import { modelName } from '@/lib/knowledgeStores';
import { channelsFrom, peopleFrom } from '@/lib/agentSlack';
import { forProject } from '@/lib/ownTemplates';
import { lookupFor, type Lookup } from '@/lib/serviceLookups';
import { LookupPicker } from './LookupPicker';
import { openRecipeEditor } from '@/lib/recipeEditor';
import { aboutAColumn, buildForTabs, opensRecipe, isWorkbook, tableField, unknownColumns, type FileTab } from '@/lib/fileTabs';
import { describeWhen, isValidCron, type When } from '@/lib/quickSchedule';
import api, { assetsApi, filesApi, projectsApi } from '@/services/api';
import { AccountsField } from './AccountsField';
import { BackupAI } from './BackupAI';
import { ColorField } from './ColorField';
import { ConnectionField } from './ConnectionField';
import { EmailPreview } from './EmailPreview';
import { firstModel, ModelFields, modelIsReady, type ModelChoice } from './KnowledgeFields';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';
import { Choice, Field, INPUT, Part, TemplateFrame, Tick } from './TemplateForm';
import { WhenPicker } from './WhenPicker';

const localTimezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const NONE: FileTab[] = [];
const exampleOf = (f: TemplateField) => (f.example === undefined ? undefined : `For example:${Array.isArray(f.example) ? ['', ...f.example].join('\n') : ` ${f.example}`}`);

/** A template that comes with a form of its own. What a question looks like comes from the setting it is for. */
export function PipelineSetup({ template: given, onBack, onShowOnMap }: { template: PipelineTemplate; onBack: () => void; onShowOnMap: () => void }) {
  const at = useLivePlace();
  const project = at.seen!;
  const components = project.components;
  // As it was when the form opened: adding its steps changes the project under it.
  const [template] = useState(() => forProject(given, project));
  const taken = useMemo(() => takenNames(project), [project]);
  const [name, setName] = useState(() => freeName(template.name, new Set([...taken].flatMap((t) => t.split('_').map((_, i, words) => words.slice(0, i + 1).join('_'))))));
  const [answers, setAnswers] = useState(() => firstAnswers(template, name));
  // Dagster+ has no Claude Code of its own.
  const byClaude = claudeCan(template) && !at.byPullRequest, claude = useClaudeHere();
  const [ownModel, setModel] = useState<ModelChoice | null>(null);
  const model = useMemo(() => ownModel ?? firstModel(components, byClaude && claude.ready), [ownModel, components, byClaude, claude.ready]);
  const [starts, setStarts] = useState<'me' | 'schedule' | 'file'>(template.watch?.folder ? 'file' : 'me');
  const [when, setWhen] = useState<When>(() => ({ cadence: 'daily', time: '08:00', weekday: 1, cron: '0 8 * * *', ...template.schedule }));
  const [timezone, setTimezone] = useState(localTimezone);

  const asked = useMemo(() => askedAbout(template, answers), [template, answers]);
  const read = useQueries({
    queries: asked.map((id) => ({
      queryKey: ['component-details', id],
      queryFn: async () => (await api.get<{ schema: any }>(`/templates/component/${id}`)).data,
      staleTime: 10 * 60_000, retry: false,
    })),
  });
  const schemas = Object.fromEntries(asked.map((id, i) => [id, read[i].data?.schema?.attributes ?? {}]));

  const table = tableField(template, answers);
  const file = String((table && answers[table.id]) ?? '').trim();
  const tables = useMemo(() => tablesOf(project.graph?.nodes as any), [project.graph?.nodes]);
  const used = [...new Set(template.form.flatMap((p) => p.fields).filter((f) => isShown(f.when, answers)).map((f) => projectAsset(answers[f.id])).filter(Boolean))];
  const { data: made } = useQuery({ queryKey: ['last-made', project.id], queryFn: () => projectsApi.lastMade(project.id), enabled: used.length > 0, retry: false });
  const { data: rows } = useQuery({ queryKey: ['template-table', project.id, projectAsset(file)], queryFn: async () => (await assetsApi.previewSaved(project.id, projectAsset(file), 20)) ?? assetsApi.previewData(project.id, projectAsset(file), { sampleLimit: 20 }),
    enabled: !!projectAsset(file) && !!made?.assets?.[projectAsset(file)]?.at, retry: false, staleTime: 30_000 });
  const { data: fileTabs = NONE, error: unread } = useQuery({
    queryKey: ['file-tabs', project.id, file], queryFn: () => filesApi.tabs(project.id, file),
    enabled: /\.(xls[xm]|csv|tsv)$/i.test(file) && !file.includes('://'), retry: false, staleTime: 30_000,
  });
  const tabs = useMemo(() => (rows?.columns?.length && projectAsset(file)
    ? [{ name: '', columns: rows.columns, text: rows.columns.filter((c) => (rows.data ?? []).some((r: any) => typeof r?.[c] === 'string')) }] : fileTabs), [rows, file, fileTabs]);
  const [chosen, setChosen] = useState<{ file: string; tabs: string[] }>({ file: '', tabs: [] });
  const picked = chosen.file === file && tabs.some((t) => chosen.tabs.includes(t.name)) ? tabs.filter((t) => chosen.tabs.includes(t.name)) : tabs.slice(0, 1);
  const columns = [...new Set(picked.flatMap((t) => t.columns))];
  const strange = unknownColumns(template, answers, picked);

  const id = toId(name);
  const { data: library } = useLibraryVersion(project.id);
  const [backup, setBackup] = useState('');
  const built = id ? withLayout(buildForTabs(template, answers, id, picked, tabs, model, components), template, library?.latest) : [];
  const canBackUp = hasAiStep(built) && !!library?.latest && !isOlder(library.latest, BACKUP_SINCE);
  const own = canBackUp ? withBackup(built, backup) : built;
  const perFile = isPerFile(template, answers);
  const watchesOnline = !!library?.latest && !isOlder(library.latest, WATCH_SINCE);
  const bucketsWork = !template.own && (!perFile || watchesOnline) && !!library?.latest && !isOlder(library.latest, BUCKET_SINCE);
  // A project that keeps files in cloud storage goes on doing that.
  const [keep, setKeep] = useState(() => { const before = storageOf(components); return { online: !!before || at.live, address: before?.address ?? '', connection: before?.connection ?? '' }; });
  const [carry, setCarry] = useState(true);
  const makesFiles = keepsFiles(own), readsOnline = readsBucket(template, answers);
  const online = bucketsWork && makesFiles && keep.online;
  const steps = id && bucketsWork ? inBucket(own, id, online ? keep.address : '', readsOnline || online ? keep.connection : '') : own;
  /** A Slack channel or somebody there is picked by name, once it is known which connection the step uses. */
  const lookupOf = (f: TemplateField): Lookup | null => {
    const [step, setting] = (f.setting ?? '').split('.');
    const at = template.steps.findIndex((s) => s.id === step);
    const like = own.filter((s) => s.component_id === template.steps[at]?.component);
    const made = own.length === template.steps.length ? own[at] : like.length === 1 ? like[0] : undefined;
    return made && !f.type ? lookupFor(setting, schemas[made.component_id], made.attributes) : null;
  };
  const notThere = template.form.flatMap((p) => p.fields).find((f) => isShown(f.when, answers) && ['file', 'folder'].includes(shapeOf(f, template, schemas).type) && isBucket(answers[f.id]) && !canBeInBucket(template, f, watchesOnline));
  /** A file on this computer, for something that runs on Dagster+. */
  const unreachable = at.byPullRequest && template.form.flatMap((p) => p.fields).find((f) => isShown(f.when, answers) && isInput(f) && ['file', 'folder'].includes(shapeOf(f, template, schemas).type) && isLocalPath(answers[f.id]));
  const watchedAnswer = String(answers[/\{\{(\w+)/.exec(template.watch?.file ?? template.watch?.folder ?? '')?.[1] ?? ''] ?? '');
  const canWatch = !!template.watch && isShown(template.watch.when, answers) && (!watchedAnswer.includes('://') || (watchesOnline && isBucket(watchedAnswer)));
  const watching = perFile || (starts === 'file' && canWatch);
  const scheduled = !watching && starts === 'schedule';
  const items = watching && id ? [...steps, ...inBucket(buildWatch(template, answers, id, steps), id, '', keep.connection)] : scheduled && id ? [...steps, buildSchedule(id, when, timezone, steps)] : steps;
  const missing = strange.length ? `There is no column “${strange[0]}” in this file.` : picked.length > 1 && answers.save_to === 'sheet' ? 'Save several tabs as files, or pick one tab for a Google Sheet.' : !id ? 'Give it a name.'
    : whatIsMissing(template, answers)
      ?? (template.form.flatMap((p) => p.fields).some((f) => isShown(f.when, answers) && isFromProject(answers[f.id]) && !projectAsset(answers[f.id])) ? 'Choose a table of this project.' : null)
      ?? (notThere ? `${notThere.label.replace(/[?:]$/, '')}: this one has to be on this computer or in the project.` : null)
      ?? (unreachable ? `${unreachable.label.replace(/[?:]$/, '')}: Dagster+ can’t reach files on this computer. Give an address in cloud storage, such as s3://my-bucket/orders.csv.` : null)
      ?? (online && !isBucket(keep.address) ? 'Give the address of a folder in cloud storage, such as s3://my-bucket/reports.' : null)
      ?? (watching && !watchedPlace(template, answers) ? 'Choose a folder, or another way to start it.' : null)
      ?? (usesAi(template) && !modelIsReady(model) ? 'Choose an AI model.'
        : scheduled && when.cadence === 'custom' && !isValidCron(when.cron) ? describeWhen(when)
          : items.some((i) => taken.has(i.instance_name)) ? 'Something in this project has this name already.' : null);
  // Dagster+ can't reach these. What starts it by changing stays where it is.
  const local = !online ? [] : template.form.flatMap((p) => p.fields).filter((f) => isShown(f.when, answers) && isInput(f) && !/credential|key/.test(f.setting ?? '') && ['file', 'folder'].includes(shapeOf(f, template, schemas).type)
    && isLocalPath(answers[f.id]) && !(watching && answers[f.id] === watchedAnswer));
  const recipes = !at.live && opensRecipe(template) && columns.length > 0 ? steps.filter((s) => s.component_id === 'pandas_pipeline') : [];
  const next = recipes.length ? {
    label: 'Add and open the steps',
    open: () => {
      const made = useProjectStore.getState().currentProject?.components.find((c) => c.attributes?.asset_name === recipes[0].attributes.asset_name);
      if (made) openRecipeEditor(made.id);
    },
  } : undefined;
  const email = emailOf(steps);
  const set = (field: string, value: unknown) => setAnswers((a) => ({ ...a, [field]: value }));

  return (
    <TemplateFrame at={at} after={local.length && carry ? async () => { await projectsApi.fixAllForPlus(project.id, items.map((i) => i.instance_name)); await useProjectStore.getState().loadProject(project.id); } : undefined} aside={email && <EmailPreview projectId={project.id} settings={email} />} title={template.title} description={template.description} steps={template.shows} items={items} show={resultOf(own, id)} runFirst={made?.ready ? used.filter((a) => !made.assets[a]?.at) : []} missing={missing} startsItself={watching} next={next} onBack={onBack} onShowOnMap={onShowOnMap} runLabel="Run it now" doneTitle="Here is the result">
      {template.form.map((part) => {
        const fields = part.fields.filter((f) => isShown(f.when, answers) && (f.type !== 'one_way' || waysOf(f, answers).length > 0));
        return fields.length > 0 && (
          <Part key={part.title} title={part.title}>
            {fields.map((f) => f.type === 'one_way' ? <Way key={f.id} field={f} answers={answers} onChange={(v) => set(f.id, v)} /> : (
              <Question key={f.id} field={f} lookup={lookupOf(f)} shape={shapeOf(f, template, schemas)} value={answers[f.id]} onChange={(v) => set(f.id, v)} projectId={project.id} tables={f.type === 'table' || asksForTable(template, f) ? tables : undefined} goesTo={online && /\.(output_dir|file_path)$/.test(f.setting ?? '') && !asksForTable(template, f) ? keep.address.trim() || 'cloud storage' : undefined} columns={aboutAColumn(f.label) ? columns : undefined}>
                {f.id === table?.id && unread && isWorkbook(file) && <p role="alert" className="mt-1 text-xs text-amber-800">{(unread as any)?.response?.data?.detail ?? 'This file couldn’t be opened.'}</p>}
                {f.id === table?.id && tabs.length > 1 && <Tabs tabs={tabs} picked={picked} several={template.tabs === 'each'} onPick={(names) => setChosen({ file, tabs: names })} />}
              </Question>
            ))}
            {next && part.title === 'What to fix' && <p className="rounded-md bg-violet-50 px-3 py-2 text-xs text-violet-900">These are only the first steps. Next you see your rows, and can add, change or remove any step.{recipes.length > 1 && ' It opens the first tab. For the others, pick their clean table on the map and choose Edit steps.'}</p>}
          </Part>
        );
      })}
      {usesAi(template) && <Part title="AI model"><ModelFields value={model} onChange={(m) => { setModel(m); if (m.provider !== model.provider) setBackup(''); }} claude={byClaude} />{canBackUp && <BackupAI projectId={project.id} model={modelName(model.provider, model.model)} value={backup ? [backup] : []} onChange={([b = '']) => setBackup(b)} claude={byClaude} />}</Part>}
      {bucketsWork && (makesFiles || readsOnline) && (
        <Part title="Where to keep files">
          {makesFiles && !at.byPullRequest && (
            <div className="flex flex-wrap gap-2">
              <Choice on={!online} onPick={() => setKeep({ ...keep, online: false })}>On this computer</Choice>
              <Choice on={online} onPick={() => setKeep({ ...keep, online: true })}>In cloud storage</Choice>
            </div>
          )}
          {makesFiles && !online && <p className="text-xs text-gray-500">What it makes is saved in your project’s folder. On Dagster+ that is gone after each run, so choose cloud storage if you want to publish it.</p>}
          {online && <Field label="Folder in cloud storage" help="An address in S3, Google Cloud Storage or Azure. What it makes goes there, and AI answers are remembered there."><input value={keep.address} onChange={(e) => setKeep({ ...keep, address: e.target.value })} placeholder="For example: s3://my-bucket/reports" className={INPUT} /></Field>}
          {local.length > 0 && (
            <div>
              <Tick on={carry} onChange={setCarry}>Copy what it reads from this computer into the project</Tick>
              <p className="mt-1 text-xs text-gray-500">{local.map((f) => f.label.replace(/[?:]$/, '')).join(', ')}: Dagster+ can’t reach {local.length === 1 ? 'it' : 'them'} here. A copy goes along, and doesn’t change when the original does.</p>
            </div>
          )}
          {watching && !!watchedAnswer && isLocalPath(watchedAnswer) && online && <p className="text-xs text-amber-800">It starts from a folder on this computer, which only works here. To use it on Dagster+, watch a folder in cloud storage.</p>}
          {(online || readsOnline) && (
            <div role="group" aria-label="Storage connection" className="text-xs font-medium text-gray-700">Storage connection
              <div className="mt-1 font-normal"><ConnectionField value={keep.connection} onChange={(connection) => setKeep({ ...keep, connection })} wanted={BUCKETS} /></div>
              {!keep.connection && <p className="mt-1 font-normal text-gray-500">Without one it uses this computer’s own sign-in, which Dagster+ doesn’t have.</p>}
            </div>
          )}
        </Part>
      )}
      <Part title="When to run">
        {!perFile && (
          <div className="flex flex-wrap gap-2">
            <Choice on={!watching && !scheduled} onPick={() => setStarts('me')}>Only when I press Run</Choice>
            {canWatch && <Choice on={watching} onPick={() => setStarts('file')}>{template.watch!.label}</Choice>}
            <Choice on={scheduled} onPick={() => setStarts('schedule')}>On a schedule</Choice>
          </div>
        )}
        {watching && (
          <p className="text-sm text-gray-700">
            {perFile ? `${template.watch!.label}, for that file only.` : template.watch!.file ? 'It starts when you save the file again.' : 'It goes over the whole folder again.'}
            {template.steps.some((s) => s.component === 'data_enricher') && ' AI only looks at what is new.'}
            {' '}It looks every 30 seconds while Dagster is running, and the first time starts by itself.
          </p>
        )}
        {scheduled && <WhenPicker when={when} setWhen={setWhen} timezone={timezone} setTimezone={setTimezone} />}
      </Part>
      <Part title="Name">
        <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} className={INPUT} />
      </Part>
    </TemplateFrame>
  );
}

/** Which way copies go between accounts. */
function Way({ field, answers, onChange }: { field: TemplateField; answers: Record<string, any>; onChange: (v: string[]) => void }) {
  const ways = waysOf(field, answers);
  const to = wayOf(field, answers)[0];
  return (
    <Field label={field.label} help={field.help}>
      <select value={ways.findIndex((w) => w.value[0] === to)} onChange={(e) => onChange(ways[Number(e.target.value)].value)} className={INPUT}>
        {ways.map((w, i) => <option key={w.label} value={i}>{w.label}</option>)}
      </select>
    </Field>
  );
}

/** Which tab of a workbook is meant. */
function Tabs({ tabs, picked, several, onPick }: { tabs: FileTab[]; picked: FileTab[]; several: boolean; onPick: (names: string[]) => void }) {
  const names = picked.map((t) => t.name);
  return (
    <fieldset className="mt-3">
      <legend className="mb-1 text-xs font-medium text-gray-700">{several ? 'Tabs to use' : 'Tab to use'}</legend>
      <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
        {tabs.map(({ name, columns }) => (
          <Choice key={name} on={names.includes(name)} onPick={() => onPick(!several ? [name] : names.includes(name) ? (names.length > 1 ? names.filter((n) => n !== name) : names) : [...names, name])}>
            {name}{columns.length ? '' : ' (empty)'}
          </Choice>
        ))}
      </div>
      {several && <p className="mt-1 text-xs text-gray-500">Each tab gets its own steps and its own result.</p>}
    </fieldset>
  );
}

/** The columns the file really has, to click instead of type. */
function Columns({ columns, value, onChange }: { columns: string[]; value: any; onChange: (v: unknown) => void }) {
  const [all, setAll] = useState(false);
  const many = Array.isArray(value);
  const has = (c: string) => (many ? value.some((v: string) => v.trim() === c) : value === c);
  return (
    <div role="group" aria-label="Columns in this file" className="mt-1.5 flex flex-wrap gap-1.5">
      {(all ? columns : columns.slice(0, 12)).map((c) => (
        <button key={c} type="button" aria-pressed={has(c)} onClick={() => onChange(!many ? c : has(c) ? value.filter((v: string) => v.trim() !== c) : [...value.filter((v: string) => v.trim()), c])}
          className={`max-w-[14rem] truncate rounded-full border px-2.5 py-0.5 text-xs ${has(c) ? 'border-primary bg-primary/10 text-primary' : 'border-gray-200 text-gray-600 hover:border-primary hover:text-primary'}`}>{c}</button>
      ))}
      {!all && columns.length > 12 && <button type="button" onClick={() => setAll(true)} className="text-xs text-primary hover:underline">{columns.length - 12} more</button>}
    </div>
  );
}

function Question({ field, lookup, shape, value, onChange, projectId, columns, tables, goesTo, children }: {
  /** What the file's columns are, for a question about one. */
  columns?: string[]; children?: React.ReactNode;
  /** What the project has, for a question about a table. */
  tables?: string[];
  /** Where in cloud storage it is put, for something the template makes. */
  goesTo?: string;
  lookup?: Lookup | null;
  field: TemplateField; shape: ReturnType<typeof shapeOf>; value: any; onChange: (v: unknown) => void; projectId: string;
}) {
  const { type, options, help } = shape;
  const label = field.required ? field.label : `${field.label}${/optional/i.test(help) || !['text', 'long_text', 'list'].includes(type) ? '' : ' (optional)'}`;
  const text = { value: value ?? '', onChange: (e: { target: { value: string } }) => onChange(e.target.value), placeholder: exampleOf(field), className: INPUT };
  if (type === 'accounts') return <AccountsField label={field.label} signIn={field.sign_in} atLeast={field.at_least} changes={field.changes} value={value ?? []} onChange={onChange} help={help} />;
  if (type === 'connection' || type === 'key') {
    return (
      <div role="group" aria-label={field.label} className="text-xs font-medium text-gray-700">{field.label}
        <div className="mt-1 font-normal">
          {type === 'connection'
            ? <ConnectionField value={value ?? ''} onChange={onChange} wanted={shape.wanted} service={shape.service} />
            : <SavedKeyField projectId={projectId} componentType={field.service ?? ''} field={shape.setting || 'api_key_env_var'} value={value ?? ''} onChange={onChange} />}
        </div>
        {help && <p className="mt-1 font-normal text-gray-500">{help}</p>}
      </div>
    );
  }
  if (lookup) return (
    <div role="group" aria-label={field.label} className="text-xs font-medium text-gray-700">{label}
      <LookupPicker key={lookup.connection} projectId={projectId} lookup={lookup} label={field.label} value={(Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' && v)}
        read={lookup.what === 'slack_people' ? peopleFrom : lookup.what === 'slack_channels' ? channelsFrom : undefined} onChange={(next) => onChange(lookup.many ? next : next[0] ?? '')} />
    </div>
  );
  if (type === 'table') return (
    <Field label={field.label} help={help}>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} className={INPUT}>
        {!value && <option value="">{tables?.length ? 'Choose a table…' : 'This project has no tables yet'}</option>}
        {[...new Set([...(value ? [value] : []), ...tables ?? []])].map((k) => <option key={k}>{k}</option>)}
      </select>
    </Field>
  );
  if (type === 'yes_no') return <div><Tick on={value === true} onChange={onChange}>{field.label}</Tick>{help && <p className="mt-1 text-xs text-gray-500">{help}</p>}</div>;
  if (type === 'file' || type === 'folder') {
    const kind = type === 'file' ? 'file' : 'directory';
    const asset = projectAsset(value), inProject = isFromProject(value);
    const pick = !!tables?.length && (
      <div role="group" aria-label={`${field.label}: where it is`} className="mb-2 flex flex-wrap gap-2">
        <Choice on={!inProject} onPick={() => inProject && onChange('')}>A file</Choice>
        <Choice on={inProject} onPick={() => !inProject && onChange(fromProject(tables.length === 1 ? tables[0] : ''))}>Something in this project</Choice>
      </div>
    );
    if (inProject) return (
      <div>
        {pick}
        <Field label={/^file$/i.test(field.label) ? 'Table' : field.label} help="It reads this table each time it runs, so there is no file to keep somewhere.">
          <select value={asset} onChange={(e) => onChange(fromProject(e.target.value))} className={INPUT}>
            {!asset && <option value="">Choose a table…</option>}
            {[...new Set([...(asset ? [asset] : []), ...tables ?? []])].map((k) => <option key={k}>{k}</option>)}
          </select>
        </Field>
        {children}
      </div>
    );
    return (
      <div>
        {pick}
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1"><Field label={label}><input {...text} /></Field></div>
          <PathBrowseButton name={shape.setting || type} schema={shape.schema} kind={kind} value={value} onPicked={onChange} />
        </div>
        {(goesTo || help) && <p className="mt-1 text-xs text-gray-500">{goesTo ? `It goes to ${goesTo}.` : help}</p>}
        {!goesTo && <LocalFileNotice value={value} kind={kind} />}
        {children}
      </div>
    );
  }
  if (isColor(shape.setting)) return (
    <div role="group" aria-label={field.label} className="text-xs font-medium text-gray-700">{field.label}
      <div className="mt-1"><ColorField label={field.label} value={value ?? ''} onChange={onChange} placeholder={String(field.example ?? '#4136d1')} className={INPUT} /></div>
      {help && <p className="mt-1 font-normal text-gray-500">{help}</p>}
    </div>
  );
  return (
    <div>
    <Field label={label} help={help}>
      {type === 'choice' ? (
        <select value={options.findIndex((o) => o.value === value)} onChange={(e) => onChange(options[Number(e.target.value)]?.value)} className={INPUT}>
          {!options.some((o) => o.value === value) && <option value={-1}>Choose…</option>}
          {options.map((o, i) => <option key={o.label} value={i}>{o.label}</option>)}
        </select>
      ) : type === 'list' ? (
        <textarea {...text} rows={Math.min(8, Math.max(3, (value?.length ?? 0) + 1))} value={(value ?? []).join('\n')} onChange={(e) => onChange(e.target.value ? e.target.value.split('\n') : [])} />
      ) : type === 'long_text' ? <textarea {...text} rows={3} />
        : type === 'number' ? <input {...text} type="number" min={shape.schema.minimum ?? 1} onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
          : <input {...text} />}
    </Field>
    {!!columns?.length && ['text', 'list'].includes(type) && <Columns columns={columns} value={type === 'list' ? value ?? [] : value} onChange={onChange} />}
    </div>
  );
}
