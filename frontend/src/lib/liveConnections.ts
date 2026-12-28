import type { LiveConnection } from '@/services/api';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "Used by 3 steps and 1 pipeline", or by name when there are only a few. */
export function usedBy(c: Pick<LiveConnection, 'steps' | 'pipelines' | 'automations' | 'inside'>): string {
  const names = [...c.steps, ...c.automations, ...c.inside];
  // A pipeline is only news when it isn't there through its steps.
  if (!names.length && c.pipelines.length) names.push(...c.pipelines);
  if (!names.length) return "Dagster+ doesn't list anything that uses it";
  if (names.length <= 3) return `Used by ${names.join(', ')}`;
  const parts = [c.steps.length && count(c.steps.length, 'step'), c.automations.length && count(c.automations.length, 'schedule or trigger').replace('schedule or triggers', 'schedules and triggers'),
    c.inside.length && count(c.inside.length, 'other connection'), !c.steps.length && c.pipelines.length && count(c.pipelines.length, 'pipeline')].filter(Boolean) as string[];
  return `Used by ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}`;
}
