/** Trying an agent on several examples, with its instructions as they are now and as they were in an earlier try. */
import { agentsApi, type AgentTry } from '@/services/api';
import { costOf, changingTools, onlyLooking } from './agentTries';
import { stepsOf } from './agentFlow';

type Settings = Record<string, any>;
export const MOST_EXAMPLES = 5;
const place = (projectId: string, a: Settings) => `dd-examples:${projectId}:${a.asset_name_prefix || 'new'}`;

/** The examples used last time. Kept in this browser only. */
export function keptExamples(projectId: string, a: Settings): string[] {
  try {
    const kept = JSON.parse(localStorage.getItem(place(projectId, a)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((t) => typeof t === 'string').slice(0, MOST_EXAMPLES) : [];
  } catch { return []; }
}
export function keepExamples(projectId: string, a: Settings, examples: string[]) {
  try { localStorage.setItem(place(projectId, a), JSON.stringify(examples)); } catch { /* no room: they are only a convenience */ }
}

export interface Outcome { state: 'waiting' | 'running' | 'done' | 'failed' | 'stopped'; text?: string; cut?: boolean; cost?: number; /** It ran on a plan. */ plan?: boolean; /** What it cost, or would have cost with a key. */ price?: number; tokens?: number; tools?: string[]; files?: string[]; seconds?: number; error?: string }

/** What a try came to: what the last step that said something answered. */
export function outcomeOfTry(t: AgentTry, a: Settings): Outcome {
  const said = stepsOf(a).map((s) => t.steps[s.id]).filter((s) => s?.text).pop();
  const all = Object.values(t.steps), sum = (of: (s: (typeof all)[number]) => number | null | undefined) => all.reduce((n, s) => n + (of(s) ?? 0), 0);
  const plan = all.some((s) => s.plan), priced = all.every((s) => !s.plan || s.price);
  const seconds = Object.values(t.steps).reduce((sum, s) => sum + (s.seconds ?? 0), 0);
  return {
    state: t.state === 'done' || t.state === 'stopped' ? t.state : 'failed',
    text: said?.text, cut: said?.cut, cost: costOf(t.steps) || undefined, ...(plan ? { plan } : {}), price: (priced && sum((s) => (s.plan ? s.price : s.cost))) || undefined,
    tokens: sum((s) => s.tokens) || undefined, tools: all.flatMap((s) => s.tools ?? []), files: all.flatMap((s) => (s.files ?? []).map((f) => f.path)), seconds: seconds ? Math.round(seconds * 10) / 10 : undefined,
    error: t.state === 'failed' ? t.error ?? 'It didn’t work.' : undefined,
  };
}

const words = (e: any) => String(e?.response?.data?.detail ?? e?.message ?? e);

/**
 * Tries every version on every example, one after the other: a project has one try at a time.
 * `say` gets each outcome as it changes. Returns a way to stop it.
 */
export function compareAll({ projectId, versions, examples, look, say, done, every = 700 }: {
  projectId: string; versions: Settings[]; examples: string[]; look: boolean;
  say: (example: number, version: number, outcome: Outcome) => void; done: () => void; every?: number;
}): () => void {
  let over = false;
  let now: string | null = null;
  const run = async () => {
    for (let e = 0; e < examples.length; e++) {
      for (let v = 0; v < versions.length; v++) {
        if (over) return;
        say(e, v, { state: 'running' });
        try {
          const a = look && changingTools(versions[v]).length ? onlyLooking(versions[v]) : versions[v];
          const id = await agentsApi.tryStart(projectId, a, examples[e]);
          now = id;
          if (over) { void agentsApi.tryStop(id).catch(() => undefined); return; }
          let t = await agentsApi.tryStatus(id);
          while (!over && (t.state === 'preparing' || t.state === 'running')) {
            await new Promise((r) => setTimeout(r, every));
            if (!over) t = await agentsApi.tryStatus(id);
          }
          if (!over) say(e, v, outcomeOfTry(t, versions[v]));
        } catch (err) {
          if (!over) say(e, v, { state: 'failed', error: words(err) });
        }
        now = null;
      }
    }
  };
  void run().then(() => { if (!over) done(); });
  return () => {
    over = true;
    if (now) void agentsApi.tryStop(now).catch(() => undefined);
  };
}
