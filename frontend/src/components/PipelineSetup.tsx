import { useMemo, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { toId } from '@/lib/agentFlow';
import { freeName, takenNames } from '@/lib/documentSources';
import {
  askedAbout, buildPipeline, buildSchedule, buildWatch, firstAnswers, isPerFile, isShown, resultOf, shapeOf, usesAi, watchedPlace, whatIsMissing,
  type PipelineTemplate, type TemplateField,
} from '@/lib/pipelineTemplates';
import { describeWhen, isValidCron, type When } from '@/lib/quickSchedule';
import api from '@/services/api';
import { ConnectionField } from './ConnectionField';
import { firstModel, ModelFields, modelIsReady } from './KnowledgeFields';
import { LocalFileNotice, PathBrowseButton } from './PathField';
import { SavedKeyField } from './SavedKeyField';
import { Choice, Field, INPUT, Part, TemplateFrame, Tick } from './TemplateForm';
import { WhenPicker } from './WhenPicker';

const localTimezone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const exampleOf = (f: TemplateField) => (f.example === undefined ? undefined : `For example:${Array.isArray(f.example) ? ['', ...f.example].join('\n') : ` ${f.example}`}`);

/** A template that comes with a form of its own. What a question looks like comes from the setting it is for. */
export function PipelineSetup({ template, onBack, onShowOnMap }: { template: PipelineTemplate; onBack: () => void; onShowOnMap: () => void }) {
  const project = useProjectStore((s) => s.currentProject)!;
  const components = project.components;
  const taken = useMemo(() => takenNames(project), [project]);
  const [name, setName] = useState(() => freeName(template.name, new Set([...taken].flatMap((t) => [t, t.replace(/_[^_]+$/, '')]))));
  const [answers, setAnswers] = useState(() => firstAnswers(template, name));
  const [model, setModel] = useState(() => firstModel(components));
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

  const id = toId(name);
  const steps = id ? buildPipeline(template, answers, id, model, components) : [];
  const perFile = isPerFile(template, answers);
  const canWatch = !!template.watch && isShown(template.watch.when, answers) && !(template.watch.file && String(answers[template.watch.file.slice(2, -2)] ?? '').includes('://'));
  const watching = perFile || (starts === 'file' && canWatch);
  const scheduled = !watching && starts === 'schedule';
  const items = watching && id ? [...steps, ...buildWatch(template, answers, id, steps)] : scheduled && id ? [...steps, buildSchedule(id, when, timezone, steps)] : steps;
  const missing = !id ? 'Give it a name.'
    : whatIsMissing(template, answers)
      ?? (watching && !watchedPlace(template, answers) ? 'Choose a folder on this computer, or another way to start it.' : null)
      ?? (usesAi(template) && !modelIsReady(model) ? 'Choose an AI model.'
        : scheduled && when.cadence === 'custom' && !isValidCron(when.cron) ? describeWhen(when)
          : items.some((i) => taken.has(i.instance_name)) ? 'Something in this project has this name already.' : null);
  const set = (field: string, value: unknown) => setAnswers((a) => ({ ...a, [field]: value }));

  return (
    <TemplateFrame title={template.title} description={template.description} steps={template.shows} items={items} show={resultOf(steps, id)} missing={missing} startsItself={watching} onBack={onBack} onShowOnMap={onShowOnMap} runLabel="Run it now" doneTitle="Here is the result">
      {template.form.map((part) => {
        const fields = part.fields.filter((f) => isShown(f.when, answers));
        return fields.length > 0 && (
          <Part key={part.title} title={part.title}>
            {fields.map((f) => (
              <Question key={f.id} field={f} shape={shapeOf(f, template, schemas)} value={answers[f.id]} onChange={(v) => set(f.id, v)} projectId={project.id} />
            ))}
          </Part>
        );
      })}
      {usesAi(template) && <Part title="AI model"><ModelFields value={model} onChange={setModel} /></Part>}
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

function Question({ field, shape, value, onChange, projectId }: {
  field: TemplateField; shape: ReturnType<typeof shapeOf>; value: any; onChange: (v: unknown) => void; projectId: string;
}) {
  const { type, options, help } = shape;
  const label = field.required ? field.label : `${field.label}${/optional/i.test(help) || !['text', 'long_text', 'list'].includes(type) ? '' : ' (optional)'}`;
  const text = { value: value ?? '', onChange: (e: { target: { value: string } }) => onChange(e.target.value), placeholder: exampleOf(field), className: INPUT };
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
  if (type === 'yes_no') return <div><Tick on={value === true} onChange={onChange}>{field.label}</Tick>{help && <p className="mt-1 text-xs text-gray-500">{help}</p>}</div>;
  if (type === 'file' || type === 'folder') {
    const kind = type === 'file' ? 'file' : 'directory';
    return (
      <div>
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1"><Field label={label}><input {...text} /></Field></div>
          <PathBrowseButton name={shape.setting || type} schema={shape.schema} kind={kind} value={value} onPicked={onChange} />
        </div>
        {help && <p className="mt-1 text-xs text-gray-500">{help}</p>}
        <LocalFileNotice value={value} kind={kind} />
      </div>
    );
  }
  return (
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
  );
}
