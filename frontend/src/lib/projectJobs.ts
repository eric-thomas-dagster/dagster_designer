/** The jobs of a project that save no asset: what older Dagster projects are made of. There can be hundreds. */
import { readable } from './agentFlow';
import { approvalPart } from './runName';
import { stepsIn } from './jobTasks';
import { pieceOf, startsOf, taskJob, taskJobs, type Project } from './pipelines';
import { describeWhen, whenOf } from './quickSchedule';

export interface JobHere { name: string; /** The code location, on Dagster+: two of them can have a job of the same name. */ location?: string; title: string; about: string; /** What starts it, or nothing when a person does. */ when: string; /** For a job made of a component, which can be changed here. */ id?: string; steps?: unknown; tasks?: number; failed: boolean }
type Listed = { name: string; [key: string]: any };
type Known = { jobs?: Listed[]; schedules?: Listed[]; automations?: NonNullable<Parameters<typeof startsOf>[2]>['automations']; /** Newest first. */ runs?: Array<{ job_name?: string | null; status: string }> };

export function jobsHere(project: Project, { jobs = [], schedules = [], automations, runs = [] }: Known): JobHere[] {
  const key = (j: Listed) => `${j.code_location ?? ''}::${j.name}`;
  const listed = new Map(jobs.map((j) => [key(j), j]));
  for (const c of taskJobs(project)) if (!listed.has(`::${c.attributes!.job_name}`)) listed.set(`::${c.attributes!.job_name}`, { name: String(c.attributes!.job_name), description: c.attributes!.description });
  const last = new Map<string, string>();
  for (const r of runs) if (r.job_name && !last.has(r.job_name)) last.set(r.job_name, r.status);
  const cron = new Map(schedules.map((s) => [key(s), s.cron_schedule ?? s.cron]));
  // A job that runs assets, made of a component: the map already shows what it makes.
  const ofAssets = new Set((project.components ?? []).filter((c) => c.attributes?.asset_keys || c.attributes?.asset_selection).map((c) => String(c.attributes!.job_name)));
  const out: JobHere[] = [];
  for (const j of listed.values()) {
    const own = taskJob(project, j.name);
    const ofSteps = (!j.code_location && ofAssets.has(j.name)) || j.selection?.length || j.attributes?.asset_keys?.length || (!own && pieceOf(project, 'job', j.name));
    if (j.name.startsWith('__') || ofSteps || approvalPart(j.name)) continue;
    const starts = startsOf(project, j.name, { automations, location: j.code_location ?? undefined });
    const named = cron.get(`${key(j)}_schedule`);
    const steps = own && stepsIn(own.attributes?.steps);
    out.push({
      name: j.name, ...(j.code_location && { location: String(j.code_location) }), title: readable(j.name), about: String(j.description ?? ''), ...(own && { id: own.id, steps: own.attributes?.steps, tasks: steps!.length }),
      when: starts.length ? starts.map((s) => s.title).join(', ') : named ? describeWhen(whenOf(String(named))) : '',
      failed: last.get(j.name) === 'FAILURE',
    });
  }
  // What needs a look comes first.
  return out.sort((a, b) => Number(b.failed) - Number(a.failed) || a.name.localeCompare(b.name, undefined, { numeric: true }) || (a.location ?? '').localeCompare(b.location ?? ''));
}

/** Every word has to be in there somewhere, with or without underscores. */
export function matching<T extends { name: string; about?: string | null; description?: string | null; when?: string }>(all: T[], asked: string): T[] {
  const words = asked.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return all;
  return all.filter((j) => { const text = `${j.name} ${j.name.replace(/_/g, ' ')} ${j.about ?? j.description ?? ''} ${j.when ?? ''}`.toLowerCase(); return words.every((w) => text.includes(w)); });
}
