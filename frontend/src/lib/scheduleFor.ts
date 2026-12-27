/** Steps that a schedule leaves out: it lists its steps by name, so one that is added later doesn't run with the rest. */
import { notify } from '@/components/Notifications';
import { useProjectStore } from '@/hooks/useProject';
import type { ComponentInstance, Project } from '@/types';
import { cronToWords } from './planSummary';
import { beingAdded, saveEdit } from './stepEdits';

const LISTS_STEPS = /(CronSchedule|AssetJob)Component$/;
const keysOf = (c: ComponentInstance): string[] => (Array.isArray(c.attributes?.asset_keys) ? c.attributes.asset_keys.map(String) : []);
const nameOf = (c: ComponentInstance) => String(c.attributes?.schedule_name || c.attributes?.job_name || c.label || c.id);
/** "every day at 7:00", or the job's name when it has no time of its own. */
export const whenItRuns = (c: ComponentInstance): string => {
  const words = typeof c.attributes?.cron_expression === 'string' ? cronToWords(c.attributes.cron_expression) : null;
  return words ? words[0].toLowerCase() + words.slice(1) : `with ${nameOf(c)}`;
};

type Missing = { schedule: ComponentInstance; next: string };
/** The schedule that runs a step right before or after this one, but not this one. Null when a schedule runs it already. */
export function leftOutBy(project: Pick<Project, 'components' | 'graph'>, key: string): Missing | null {
  const lists = (project.components ?? []).filter((c) => LISTS_STEPS.test(c.component_type) && keysOf(c).length > 0);
  if (!lists.length || lists.some((c) => keysOf(c).includes(key))) return null;
  const keyOf = new Map(project.graph.nodes.map((n) => [n.id, String((n.data as any)?.asset_key || n.id)]));
  const lines = project.graph.edges.map((e) => [keyOf.get(e.source), keyOf.get(e.target)]);
  // The steps it reads from say more about when it should run than the ones that read it.
  const nextTo = [...lines.filter(([, to]) => to === key).map(([from]) => from), ...lines.filter(([from]) => from === key).map(([, to]) => to)];
  for (const next of nextTo) {
    const schedule = next && lists.find((c) => keysOf(c).includes(next));
    if (schedule) return { schedule, next: next! };
  }
  return null;
}

/** Adds the step to the schedule. Taken back, with the reason, when the project doesn't load with it. */
export async function addToSchedule(projectId: string, scheduleId: string, key: string): Promise<boolean> {
  const project = useProjectStore.getState().currentProject;
  const schedule = project?.id === projectId ? project.components.find((c) => c.id === scheduleId) : null;
  if (!schedule || keysOf(schedule).includes(key)) return !!schedule;
  try {
    const { written, result } = saveEdit(projectId, { ...schedule, attributes: { ...schedule.attributes, asset_keys: [...keysOf(schedule), key] } });
    await written;
    const { ok, error } = await result;
    if (ok) notify.success(`${key} now runs ${whenItRuns(schedule)} too.`);
    else notify.problem(`${key} can't run on this schedule, so it was left as it was:\n${error}`, { title: 'Change undone' });
    return ok;
  } catch (error) {
    notify.problem(error, { title: 'Could not add it to the schedule' });
    return false;
  }
}

const TRIES = 90;
/** After steps were added: once they are on the map and connected, says so when a schedule leaves them out. */
export function offerSchedule(projectId: string, steps: string[], tries = TRIES): void {
  setTimeout(() => {
    const project = useProjectStore.getState().currentProject;
    if (project?.id !== projectId || !project.components.some((c) => steps.includes(c.id))) return;
    if (!steps.some((s) => beingAdded.has(s))) {
      const mine = project.graph.nodes.filter((n) => steps.includes(String((n.data as any)?.component_id))).map((n) => String((n.data as any)?.asset_key || n.id));
      for (const key of mine) {
        const missing = leftOutBy(project, key);
        if (!missing) continue;
        notify.info(`${missing.next} runs ${whenItRuns(missing.schedule)}, but ${key} doesn't yet.`, {
          durationMs: 20_000, action: { label: 'Run it then too', onClick: () => void addToSchedule(projectId, missing.schedule.id, key) },
        });
        return;
      }
    }
    if (tries > 1) offerSchedule(projectId, steps, tries - 1);
  }, 1_000);
}
