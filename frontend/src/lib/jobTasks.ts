/**
 * The tasks of a job that saves no data of its own: commands to run and functions to call, and what each waits for.
 * They come from the component's own steps, or from Dagster for a job that somebody wrote in Python.
 */
import { readable, toId } from './agentFlow';
import { layoutLeftToRight } from './graphLayout';
import { BOX, type PictureBox } from './pipelines';

type Settings = Record<string, any>;
/** One step, the way the component saves it. Settings Designer doesn't show stay as they are. */
export type RawStep = Settings & { id: string };
export interface Task { id: string; title: string; /** The boxes of a group are drawn together. */ group: string; /** What it runs: a command, or the name of a function. */ does: string; after: string[]; /** Anything out of the ordinary, in words. */ notes: string[]; about: string; writes: string[] }

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
const last = (path: string) => path.split(/[.:]/).pop() ?? path;

export const stepsIn = (v: unknown): RawStep[] => (Array.isArray(v) ? v.filter((s) => s && typeof s === 'object' && s.id != null).map((s) => ({ ...s, id: String(s.id) })) : []);

/** Steps whose answer this one reads. It waits for those too, whether it says so or not. */
export const readsFrom = (s: RawStep, ids: Iterable<string>): string[] => {
  const given = [...strings(s.inputs), ...strings(s.expand)];
  return [...ids].filter((id) => id !== s.id && given.some((g) => g === id || (g.startsWith(id) && /^[.:[/]/.test(g.slice(id.length)))));
};

export const RULES: Array<{ rule: string; say: string }> = [
  { rule: 'all_success', say: 'When everything before it worked' },
  { rule: 'none_failed', say: 'When nothing before it failed, also if some were skipped' },
  { rule: 'none_failed_min_one_success', say: 'When nothing before it failed and at least one worked' },
  { rule: 'one_success', say: 'When at least one before it worked' },
  { rule: 'all_done', say: 'Always, also when something before it failed' },
];

const whatItDoes = (s: RawStep): string => String(s.command ?? (s.command_file ? String(s.command_file).split(/[\\/]/).pop() : s.command_callable ?? s.callable_path ?? '')).trim();
/** "K8sJobAssetComponent" is a "K8s job" to the reader. */
const componentName = (type: string) => readable(last(type).replace(/(Asset)?Component$/, '').replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_').toLowerCase());
const writes = (s: RawStep): string[] => (s.outlets && typeof s.outlets === 'object' && !Array.isArray(s.outlets) ? Object.entries(s.outlets).map(([k, v]) => String(v ?? k)) : list(s.outlets));

export function tasksOf(steps: RawStep[]): Task[] {
  const ids = new Set(steps.map((s) => s.id));
  return steps.map((s) => {
    const does = whatItDoes(s);
    const at = s.id.lastIndexOf('.');
    const retries = Number(s.retries) || 0;
    const rule = s.teardown ? 'all_done' : String(s.trigger_rule ?? 'all_success');
    return {
      id: s.id, title: readable(s.id.slice(at + 1)), group: at > 0 ? s.id.slice(0, at) : '',
      // The marks around a template only matter to the file.
      does: s.command || s.command_file ? does.replace(/\{%-?\s*(end)?raw\s*-?%\}/g, '').trim().split('\n')[0] : does ? last(does) : s.component ? componentName(String(s.component)) : '',
      after: [...new Set([...list(s.depends_on).filter((d) => ids.has(d)), ...readsFrom(s, ids)])].filter((d) => d !== s.id),
      about: String(s.description ?? ''), writes: writes(s),
      notes: [
        s.branch && 'Chooses what runs next',
        s.expand && 'Runs once for each item',
        strings(s.resources).length > 0 && `Uses ${[...new Set(strings(s.resources))].map((r) => readable(r.replace(/_resource$/, ''))).join(', ')}`,
        rule !== 'all_success' && (RULES.find((r) => r.rule === rule)?.say ?? rule),
        retries > 0 && `If it fails, tries ${retries === 1 ? 'once' : `${retries} times`} more`,
      ].filter(Boolean) as string[],
    };
  });
}

/** Everything that can only run after this one. It can't wait for any of those. */
export function laterThan(tasks: Task[], id: string): Set<string> {
  const later = new Set<string>();
  for (let more = [id]; more.length;) {
    const next = tasks.filter((t) => !later.has(t.id) && t.after.some((a) => more.includes(a))).map((t) => t.id);
    next.forEach((n) => later.add(n));
    more = next;
  }
  return later;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The step with these settings changed. An empty one goes, so the component's own default counts again. */
export function changed(steps: RawStep[], id: string, to: Settings): RawStep[] {
  return steps.map((s) => {
    if (s.id !== id) return s;
    const next = Object.fromEntries(Object.entries({ ...s, ...to }).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))) as RawStep;
    return same(next, s) ? s : next;
  });
}

/** A new task that runs a command, after `after`. */
export function withTask(steps: RawStep[], name: string, command: string, after: string[]): RawStep[] {
  const taken = new Set(steps.map((s) => s.id));
  const base = toId(name) || 'task';
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}_${i}`;
  return [...steps, { id, command, ...(after.length && { depends_on: after }) }];
}

/** Without that task. What waited for it now waits for what it waited for itself. */
export function withoutTask(steps: RawStep[], id: string): RawStep[] {
  const gone = list(steps.find((s) => s.id === id)?.depends_on);
  return steps.filter((s) => s.id !== id).map((s) => {
    const deps = list(s.depends_on);
    return deps.includes(id) ? { ...s, depends_on: [...new Set(deps.flatMap((d) => (d === id ? gone : [d])))].filter((d) => d !== s.id) } : s;
  });
}

/** Who reads what this task answers, so it can't just go. */
export const usedBy = (steps: RawStep[], id: string): string[] => steps.filter((s) => readsFrom(s, [id]).length).map((s) => s.id);

export interface Frame { id: string; title: string; x: number; y: number; width: number; height: number }
const PAD = 12; const HEAD = 24;
/** Boxes, lines and a frame around each group, left to right. */
export function drawTasks(tasks: Task[], starts: Array<{ title: string; detail: string }>): { boxes: PictureBox[]; lines: Array<{ source: string; target: string; near: boolean }>; frames: Frame[] } {
  const boxes: Array<Omit<PictureBox, 'x' | 'y'>> = [
    ...starts.map((s, i) => ({ id: `start:${i}`, kind: 'start' as const, title: s.title, detail: s.detail })),
    ...tasks.map((t) => ({ id: `task:${t.id}`, kind: 'task' as const, title: t.title, detail: t.does, key: t.id, marks: t.notes })),
  ];
  const lines = tasks.flatMap((t) => t.after.map((a) => ({ source: `task:${a}`, target: `task:${t.id}`, near: false })));
  const first = tasks.filter((t) => !t.after.length);
  starts.forEach((_, i) => first.forEach((t) => lines.push({ source: `start:${i}`, target: `task:${t.id}`, near: false })));
  const groupOf = new Map(tasks.map((t) => [`task:${t.id}`, t.group]));
  const at = layoutLeftToRight(boxes.map((b) => ({ id: b.id, group: groupOf.get(b.id) || undefined, ...BOX })), lines, { below: PAD, between: HEAD }, 56);
  const placed = boxes.map((b) => ({ ...b, ...(at.get(b.id) ?? { x: 0, y: 0 }) }));
  const frames = [...new Set(tasks.map((t) => t.group).filter(Boolean))].map((g) => {
    const inside = placed.filter((b) => groupOf.get(b.id) === g);
    const x = Math.min(...inside.map((b) => b.x)) - PAD; const y = Math.min(...inside.map((b) => b.y)) - HEAD;
    return { id: `group:${g}`, title: readable(g.replace(/\./g, ' / ')), x, y, width: Math.max(...inside.map((b) => b.x)) + BOX.width + PAD - x, height: Math.max(...inside.map((b) => b.y)) + BOX.height + PAD - y };
  });
  return { boxes: placed, lines, frames };
}
