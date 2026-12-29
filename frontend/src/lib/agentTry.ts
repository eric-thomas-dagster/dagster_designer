import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { agentsApi, type AgentTry } from '@/services/api';
import { readable } from './agentFlow';
import { eventOf, fromTeams } from './agentTriggers';
import { changingTools, earlierTries, onlyLooking, rememberTry, type EarlierTry } from './agentTries';

type Settings = Record<string, any>;
export const isTrying = (t: AgentTry | null | undefined) => t?.state === 'preparing' || t?.state === 'running';

/** What to type to try it, or null when it can also run on what it's set up to read. */
export function tryNeeds(a: Settings): string | null {
  const kind = a.source?.kind ?? 'literal';
  if (kind === 'slack' || fromTeams(a)) return 'A message somebody could send it';
  if (eventOf(a)) return `An example of ${eventOf(a)!.label.replace(/^A/, 'a')}`;
  if (kind === 'asked' || (kind === 'literal' && !String(a.source?.text ?? '').trim())) return 'Something for it to work on';
  return null;
}

/** One run of the agent as it is on screen, before it's added. Leaving the screen stops it. */
/** Something said to a step after it answered. */
export interface Told { step: string; words: string }
/** The steps with that added to its instructions, so it holds for every run. */
export const keepTold = (steps: Settings[], { step, words }: Told): Settings[] => steps.map((s) => (s.id === step ? { ...s, system_prompt: [String(s.system_prompt ?? '').trimEnd(), words].filter(Boolean).join('\n\n') } : s));
export const isKept = (steps: Settings[], { step, words }: Told) => !!steps.find((s) => s.id === step && String(s.system_prompt ?? '').includes(words));

export function useAgentTry(projectId?: string) {
  const [id, setId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const { data, error } = useQuery({
    queryKey: ['agent-try', id], queryFn: () => agentsApi.tryStatus(id!), enabled: !!id, retry: 2,
    refetchInterval: (q) => (q.state.data && !isTrying(q.state.data) ? false : 700),
  });
  const [look, setLook] = useState(true);
  const [earlier, setEarlier] = useState<EarlierTry[]>([]);
  const asked = useRef<Settings>({});
  /** What was said to each step after its first answer. */
  const [told, setTold] = useState<Told[]>([]);
  const kept = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId || !id || !data || isTrying(data) || data.state === 'stopped' || kept.current === id || !Object.keys(data.steps).length) return;
    kept.current = id;
    setEarlier(rememberTry(projectId, asked.current, { at: new Date().toISOString(), steps: asked.current.steps ?? [], answers: data.steps, ok: data.state === 'done' }));
  }, [projectId, id, data]);
  const current = useRef(id);
  current.current = id;
  useEffect(() => () => { if (current.current) void agentsApi.tryStop(current.current).catch(() => undefined); }, []);
  const said = (e: any) => String(e?.response?.data?.detail ?? e?.message ?? e);
  return {
    projectId,
    /** What was typed for the last one. */
    typed,
    result: id ? data ?? null : null,
    busy: starting || (!!id && !error && (!data || isTrying(data))),
    problem: problem ?? (error ? said(error) : data?.error ?? null),
    /** Its tries so far, newest first. */
    earlier,
    recall: (attributes: Settings) => { if (projectId) setEarlier(earlierTries(projectId, attributes)); },
    /** Leave out what could change something while trying. */
    look, setLook,
    /** `only`: this step alone, with what the others answered last time. */
    told,
    /** `reply`: what that step should change. It carries on from its last answer. */
    start: async (attributes: Settings, text: string, only?: string, reply?: string) => {
      if (!projectId) return;
      setProblem(null);
      setTyped(text);
      setStarting(true);
      asked.current = attributes;
      setTold((was) => (reply && only ? [...was, { step: only, words: reply }] : only ? was.filter((t) => t.step !== only) : []));
      try { setId(await agentsApi.tryStart(projectId, look && changingTools(attributes).length ? onlyLooking(attributes) : attributes, text, only && id ? { only, after: id, reply } : undefined)); } catch (e) { setId(null); setProblem(said(e)); } finally { setStarting(false); }
    },
    stop: () => (id ? agentsApi.tryStop(id).catch(() => undefined) : undefined),
  };
}
export type Trying = ReturnType<typeof useAgentTry>;

/** What a step came to, in a few words. */
export function outcomeOf(s: AgentTry['steps'][string]): string {
  if (s.state === 'running') return 'Working…';
  if (s.state === 'skipped') return 'Not needed this time';
  if (s.state === 'failed') return 'Didn’t work';
  return [s.picked ? `Chose ${readable(s.picked)}` : '', s.tools?.length ? `Used ${[...new Set(s.tools)].map(readable).join(', ')}` : '', s.seconds != null ? `${s.seconds} s` : '',
    s.cost ? `$${s.cost < 0.01 ? s.cost.toFixed(4) : s.cost.toFixed(2)}` : ''].filter(Boolean).join(' · ') || 'Done';
}
