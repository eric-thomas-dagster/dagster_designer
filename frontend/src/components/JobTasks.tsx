import { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { automationsApi } from '@/services/api';
import { readable } from '@/lib/agentFlow';
import { changed, drawTasks, laterThan, RULES, stepsIn, tasksOf, usedBy, withoutTask, withTask, type RawStep, type Task } from '@/lib/jobTasks';
import { BoxesAndLines } from './PipelinePicture';

type Starts = Array<{ title: string; detail: string }>;
const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary';
const LABEL = 'mb-1 block text-xs font-medium text-gray-700';

/** The tasks of a job as a picture. Click one to read it, and with `onChange`, to change it. */
export function JobTasks({ steps, tasks: given, starts = [], onChange, tallest = 360 }: {
  /** The steps as the component saves them. */ steps?: unknown;
  /** Or what Dagster says about a job written in Python. */ tasks?: Task[];
  starts?: Starts; onChange?: (steps: RawStep[]) => void; tallest?: number;
}) {
  const raw = useMemo(() => stepsIn(steps), [steps]);
  const tasks = useMemo(() => given ?? tasksOf(raw), [given, raw]);
  const [picked, setPicked] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const started = JSON.stringify(starts);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `started` says when `starts` really changed
  const drawn = useMemo(() => drawTasks(tasks, starts), [tasks, started]);
  const one = tasks.find((t) => t.id === picked);
  return (
    <div className="space-y-2">
      {tasks.length > 0 && <BoxesAndLines {...drawn} picked={one?.id} onPick={(id) => { setAdding(false); setPicked(id === picked ? null : id); }} tallest={tallest} label="What starts it and its tasks" />}
      {one && <TaskPanel key={one.id} task={one} tasks={tasks} steps={raw} onChange={onChange} onClose={() => setPicked(null)} />}
      {onChange && (adding
        ? <NewTask after={one?.id ?? ''} tasks={tasks} onCancel={() => setAdding(false)} onAdd={(name, command, after) => { const next = withTask(raw, name, command, after); onChange(next); setAdding(false); setPicked(next[next.length - 1].id); }} />
        : (
          <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">
            <Plus className="h-3.5 w-3.5" aria-hidden /> Add a task
          </button>
        ))}
    </div>
  );
}

function TaskPanel({ task, tasks, steps, onChange, onClose }: { task: Task; tasks: Task[]; steps: RawStep[]; onChange?: (steps: RawStep[]) => void; onClose: () => void }) {
  const step = steps.find((s) => s.id === task.id);
  const [draft, setDraft] = useState<Record<string, any>>({});
  const saved = JSON.stringify(step);
  useEffect(() => setDraft({}), [saved]);
  const title = (id: string) => tasks.find((t) => t.id === id)?.title ?? readable(id);
  const close = <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>;
  const head = (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h4 className="text-sm font-semibold text-gray-900">{task.group && <span className="font-normal text-gray-500">{readable(task.group)} / </span>}{task.title}</h4>
        {task.about && !(onChange && step) && <p className="mt-0.5 whitespace-pre-line text-xs text-gray-600">{task.about}</p>}
      </div>
      {close}
    </div>
  );
  if (!step || !onChange) {
    return (
      <section aria-label={task.title} className="space-y-2 rounded-md border border-gray-200 bg-white p-4">
        {head}
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-gray-700">
          {task.does && <><dt className="text-gray-500">Runs</dt><dd className="break-all font-mono">{step?.command ?? step?.callable_path ?? task.does}</dd></>}
          {task.after.length > 0 && <><dt className="text-gray-500">Waits for</dt><dd>{task.after.map(title).join(', ')}</dd></>}
          {task.writes.length > 0 && <><dt className="text-gray-500">Writes</dt><dd>{task.writes.join(', ')}</dd></>}
          {task.notes.map((n) => <dd key={n} className="col-span-2">{n}</dd>)}
        </dl>
      </section>
    );
  }
  const now = { ...step, ...draft } as RawStep;
  const set = (to: Record<string, any>) => setDraft((d) => ({ ...d, ...to }));
  const next = changed(steps, task.id, draft);
  const dirty = JSON.stringify(next) !== JSON.stringify(steps);
  const runs = (['command', 'command_file', 'command_callable', 'callable_path'] as const).find((k) => step[k] != null);
  const empty = !!runs && !String(now[runs] ?? '').trim();
  const later = laterThan(tasks, task.id);
  const waits: string[] = Array.isArray(now.depends_on) ? now.depends_on.map(String) : tasksOf([now, ...steps.filter((s) => s.id !== now.id)])[0].after;
  const reads = tasks.filter((t) => task.after.includes(t.id) && !(Array.isArray(step.depends_on) ? step.depends_on : []).includes(t.id)).map((t) => t.id);
  const canWaitFor = tasks.filter((t) => t.id !== task.id && !later.has(t.id) && !reads.includes(t.id));
  const number = (name: string, label: string, after: string, fallback?: number) => (
    <label className="text-xs text-gray-700">{label}{' '}
      <input type="number" min={0} value={now[name] ?? fallback ?? ''} onChange={(e) => set({ [name]: e.target.value === '' ? undefined : Number(e.target.value) })}
        className="mx-1 w-20 rounded-md border border-gray-300 px-2 py-1 text-sm" />{after}</label>
  );
  const needs = usedBy(steps, task.id);
  return (
    <section aria-label={task.title} className="space-y-3 rounded-md border border-primary/40 bg-white p-4">
      {head}
      <label className="block"><span className={LABEL}>What it is for</span>
        <input className={INPUT} value={now.description ?? ''} onChange={(e) => set({ description: e.target.value })} /></label>
      {runs && (
        <label className="block"><span className={LABEL}>{{ command: 'Command it runs', command_file: 'File with the command it runs', command_callable: 'Function that gives the command', callable_path: 'Function it runs, as module:function' }[runs]}</span>
          {runs === 'command'
            ? <textarea rows={Math.min(8, Math.max(2, String(now.command ?? '').split('\n').length))} className={`${INPUT} font-mono`} value={now.command ?? ''} onChange={(e) => set({ command: e.target.value })} />
            : <input className={`${INPUT} font-mono`} value={now[runs] ?? ''} onChange={(e) => set({ [runs]: e.target.value })} />}</label>
      )}
      {(canWaitFor.length > 0 || reads.length > 0) && (
        <fieldset><legend className={LABEL}>Waits for</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {reads.map((id) => <label key={id} className="inline-flex items-center gap-1.5 text-xs text-gray-500" title="It uses what this one answers"><input type="checkbox" checked disabled />{title(id)}</label>)}
            {canWaitFor.map((t) => (
              <label key={t.id} className="inline-flex items-center gap-1.5 text-xs text-gray-800">
                <input type="checkbox" checked={waits.includes(t.id)} onChange={(e) => set({ depends_on: e.target.checked ? [...waits.filter((w) => !reads.includes(w)), t.id] : waits.filter((w) => w !== t.id && !reads.includes(w)) })} />
                {t.group ? `${readable(t.group)} / ${t.title}` : t.title}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {waits.length + reads.length > 0 && !step.teardown && (
        <label className="block"><span className={LABEL}>When it runs</span>
          <select className={INPUT} value={String(now.trigger_rule ?? 'all_success')} onChange={(e) => set({ trigger_rule: e.target.value === 'all_success' ? undefined : e.target.value })}>
            {RULES.map((r) => <option key={r.rule} value={r.rule}>{r.say}</option>)}
          </select></label>
      )}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {number('retries', 'If it fails, try', 'more times', 0)}
        {Number(now.retries) > 0 && number('retry_delay_seconds', 'with', 'seconds between', 1)}
        {number('execution_timeout_seconds', 'Stop it after', 'seconds')}
      </div>
      {task.writes.length > 0 && <p className="text-xs text-gray-600">Writes {task.writes.join(', ')}.</p>}
      <div className="flex items-center justify-between gap-3">
        <button type="button" disabled={steps.length < 2 || needs.length > 0} title={needs.length ? `${needs.map(title).join(' and ')} uses what it answers` : steps.length < 2 ? 'It is the only task' : undefined}
          onClick={() => { onClose(); onChange(withoutTask(steps, task.id)); }} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" aria-hidden /> Remove this task</button>
        <div className="flex gap-2">
          {dirty && <button type="button" onClick={() => setDraft({})} className="rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50">Undo</button>}
          <button type="button" disabled={!dirty || empty} onClick={() => onChange(next)} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-white hover:bg-accent disabled:opacity-40">Save this task</button>
        </div>
      </div>
    </section>
  );
}

function NewTask({ tasks, after, onAdd, onCancel }: { tasks: Task[]; after: string; onAdd: (name: string, command: string, after: string[]) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [wait, setWait] = useState(after);
  return (
    <section aria-label="Add a task" className="space-y-3 rounded-md border border-primary/40 bg-white p-4">
      <label className="block"><span className={LABEL}>Name</span><input autoFocus className={INPUT} value={name} placeholder="Tell the team" onChange={(e) => setName(e.target.value)} /></label>
      <label className="block"><span className={LABEL}>Command it runs</span><textarea rows={2} className={`${INPUT} font-mono`} value={command} placeholder="python scripts/tell_team.py" onChange={(e) => setCommand(e.target.value)} /></label>
      {tasks.length > 0 && (
        <label className="block"><span className={LABEL}>Runs after</span>
          <select className={INPUT} value={wait} onChange={(e) => setWait(e.target.value)}>
            <option value="">Nothing, it starts first</option>
            {tasks.map((t) => <option key={t.id} value={t.id}>{t.group ? `${readable(t.group)} / ${t.title}` : t.title}</option>)}
          </select></label>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50">Cancel</button>
        <button type="button" disabled={!name.trim() || !command.trim()} onClick={() => onAdd(name, command.trim(), wait ? [wait] : [])} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-white hover:bg-accent disabled:opacity-40">Add it</button>
      </div>
    </section>
  );
}

/** The same picture for a job written in Python, or one on Dagster+: only Dagster knows its tasks. */
export function TasksFromDagster({ projectId, job, codeLocation, starts }: { projectId: string; job: string; codeLocation?: string; starts: Starts }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['job-tasks', projectId, job, codeLocation], queryFn: () => automationsApi.tasks(projectId, job, codeLocation), staleTime: 60_000, retry: false });
  const tasks = useMemo<Task[] | undefined>(() => data?.map((t) => {
    const at = t.id.lastIndexOf('.');
    return { id: t.id, title: readable(t.id.slice(at + 1)), group: at > 0 ? t.id.slice(0, at) : '', does: t.does === t.id.slice(at + 1) ? '' : t.does, after: t.after, notes: [], about: t.about, writes: [] };
  }), [data]);
  if (isLoading) return <p role="status" className="text-xs text-gray-500">Reading its tasks from Dagster. That takes longer while Dagster is still starting.</p>;
  if (error) return <p role="alert" className="text-xs text-gray-600">{(error as any)?.response?.data?.detail ?? "Its tasks couldn't be read."}</p>;
  if (!tasks?.length) return <p className="text-xs text-gray-500">Dagster knows no tasks for it.</p>;
  return <JobTasks tasks={tasks} starts={starts} />;
}
