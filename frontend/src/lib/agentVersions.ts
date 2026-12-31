/** An agent's history: what its project's git repository kept of it, joined with what its runs say they went by. */
import type { AgentVersions } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { readable, stepsOf } from './agentFlow';
import type { AgentRun } from './agentHistory';
import { lookupsIn } from './agentLookups';
import { changesFrom, sorted } from './agentTries';

type Settings = Record<string, any>;
/** `settings`: missing when only its runs tell that it was different then. `changes`: from the one before it, when both are known. */
export interface Version { id: string; at: number; now: boolean; settings?: Settings; note: string; changes: string[] | null; runs: AgentRun[] }

/** Its name stays with its runs and with what reads its answers, so it never goes back. */
const NAME = 'asset_name_prefix';
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const PARTS: [RegExp, string][] = [[/^source$|^upstream_/, 'what goes in'], [/^outputs$/, 'what it saves'], [/^policy$/, 'what it may spend and do'], [/^retry_/, 'how often it is tried again'], [/^partition_/, 'how its runs are split up']];

/** How `then` differs from `now`, in words: its steps, and then the rest of its settings. */
export function differences(then: Settings, now: Settings): string[] {
  const other = [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((k) => k !== 'steps' && k !== NAME && !same(then[k], now[k]));
  const parts = [...new Set(other.map((k) => PARTS.find(([is]) => is.test(k))?.[1] ?? 'other settings'))];
  return [...changesFrom(stepsOf(then), stepsOf(now)), ...(parts.length ? [`The whole agent: ${parts.join(', ')}`] : [])];
}

/** Newest first. Without `kept`, only what the runs tell. */
export function versionsOf(kept: AgentVersions | undefined, runs: AgentRun[]): Version[] {
  const all: (Version & { name?: string | null })[] = (kept?.versions ?? []).map((v) => ({ id: v.id, at: v.at, now: false, settings: v.settings, note: v.note, changes: null, runs: [], name: v.version }));
  if (kept && !kept.kept) all.unshift({ id: 'now', at: kept.now.at, now: true, settings: kept.now.settings, note: '', changes: null, runs: [], name: kept.now.version });
  const saved = [...all], current = saved[0];
  // It was changed when its file was, which can be long before somebody kept it.
  if (current && kept!.kept) current.at = Math.min(current.at, kept!.now.at);
  const of = new Map<AgentRun, Version>();
  for (const r of runs) {
    // The same words can have been there twice: then it is the last one from before the run.
    const alike = r.version ? saved.filter((v) => v.name === r.version) : [];
    // Going by the time is for when the name isn't known: Dagster can still run the one before for a while after a change.
    let v = alike.find((a) => a.at <= r.at) ?? alike[alike.length - 1] ?? (kept && r.at >= kept.now.at && !(r.version && current.name) ? current : undefined);
    if (!v && r.version) {
      const id = `run ${r.version}`;
      v = all.find((a) => a.id === id) ?? { id, at: r.at, now: false, note: '', changes: null, runs: [] };
      if (!all.includes(v)) all.push(v);
    }
    if (v) of.set(r, v);
  }
  // A run that failed doesn't say what it went by. Between two of the same, it was that one too.
  runs.forEach((r, i) => {
    if (of.has(r)) return;
    const [later, earlier] = [runs.slice(0, i).reverse(), runs.slice(i + 1)].map((side) => { const near = side.find((x) => x.version && of.has(x)); return near && of.get(near); });
    if (later && later === earlier) of.set(r, later);
  });
  runs.forEach((r) => { const v = of.get(r); if (v) { v.runs.push(r); v.at = Math.min(v.at, r.at); } });
  const newest = runs.find((r) => r.version), today = current ?? (newest && of.get(newest));
  all.sort((a, b) => Number(b === today) - Number(a === today) || b.at - a.at);
  return all.map(({ name: _name, ...v }, i) => {
    const before = all.slice(i + 1).find((x) => x.settings);
    return { ...v, now: i === 0, changes: v.settings && before ? differences(v.settings, before.settings!) : null };
  });
}

/** What to save so that the agent is as it was then, under the name it has now. */
export function goingBack(then: Settings, now: Settings): { attributes: Settings; remove: string[] } {
  const { [NAME]: _name, ...attributes } = then;
  return { attributes, remove: Object.keys(now).filter((k) => k !== NAME && !(k in then)) };
}

function names(value: unknown, setting = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => names(v, setting));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => names(v, k));
  if (typeof value !== 'string' || !value || value.includes('{{')) return [];
  return /resource_key$/.test(setting) ? [value] : /^upstream_asset_keys?$/.test(setting) ? value.split(',').map((v) => v.trim()) : [];
}
/** What `then` used that can't be found in the project now. What the agent uses today is there, wherever it was made. */
export function goneSince(then: Settings, now: Settings, known: string[], components: ComponentInstance[]): string[] {
  const today = new Set(names(now)), there = new Set(known), lookups = new Set(lookupsIn(components as any).map((l) => l.assetName));
  return [...new Set(names(then).filter((n) => !today.has(n)).flatMap((n) => {
    if (!there.has(n)) return [readable(n)];
    // The tool that searches a knowledge base can outlive it.
    const base = /^Lets agents look things up in (.+)\.$/.exec(String(components.find((c) => c.attributes?.mcp_server_resource_key === n)?.attributes?.description ?? ''))?.[1];
    return base && !lookups.has(base) && !/runs$|^Charts and files$/.test(base) ? [readable(base)] : [];
  }))];
}
