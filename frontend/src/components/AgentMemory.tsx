import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Brain, Loader2, Trash2 } from 'lucide-react';
import { canUseTools, giveTool, takeTool } from '@/lib/agentCanvas';
import { readable, stepsOf, type Step } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type AgentMemory as Memory } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { INPUT_CLASS } from './AgentFields';
import { confirmDialog } from './Notifications';

const BUTTON = 'whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const LINK = 'whitespace-nowrap text-xs font-medium text-primary hover:underline disabled:opacity-50';
/** What a step is told so that it really looks first. It stands with its own instructions, for people to change. */
export const TOLD = 'Before you answer, look up what you remember about this person with recall. When they tell you something that will still matter next time, such as their name or what they prefer, save it with remember. Never save card numbers, passwords or health details.';
const tell = (s: Step): Step => (String(s.system_prompt ?? '').includes(TOLD) ? s : { ...s, system_prompt: [String(s.system_prompt ?? '').trim(), TOLD].filter(Boolean).join('\n\n') });
const untell = (s: Step): Step => ({ ...s, system_prompt: String(s.system_prompt ?? '').replace(TOLD, '').trim() });

const FROM: Record<string, string> = { 'slack/user': 'Slack', 'teams/user': 'Teams' };
const who = (p: Memory['people'][number]) => (FROM[p.from] ? `${p.person} in ${FROM[p.from]}` : p.from !== 'person' || p.person !== 'me' ? p.person : 'You, and anyone who runs an agent without Slack or Teams');
/** `{{ project_root }}/agent_memory` as people say it. */
const place = (where: string) => { const inside = where.match(/^\{\{\s*project_root\s*\}\}[\\/](.+)$/); return inside ? `the folder ${inside[1]} of this project` : where; };

/** The steps that can remember somebody. */
export const ableTo = (attributes: Record<string, any>) => stepsOf(attributes).filter((s) => canUseTools(s) && s.op !== 'mcp_call' && s.op !== 'plan');
export const usingIt = (attributes: Record<string, any>, server?: string) => stepsOf(attributes).filter((s) => JSON.stringify(s).includes(`"server_resource_key":"${server}"`));
/** All its steps, with this one remembering people. */
export const withMemory = (attributes: Record<string, any>, id: string, server: string) => stepsOf(giveTool(attributes, id, server)).map((s) => (s.id === id ? tell(s) : s));
/** All its steps, with none of them remembering anybody. */
export function withoutMemory(attributes: Record<string, any>, server: string) {
  const using = usingIt(attributes, server);
  return stepsOf(using.reduce((a, s) => takeTool(a, s.id, server), attributes)).map((s) => (using.some((u) => u.id === s.id) ? untell(s) : s));
}

/** Whether an agent remembers the people it talks to, and everything that is remembered, to delete. Shows nothing until the project's library can do it. */
export function AgentMemory({ projectId, agent, onSteps, onChanged }: { projectId: string; agent: ComponentInstance; onSteps: (steps: unknown[]) => Promise<void>; onChanged: () => Promise<unknown> }) {
  const attributes = agent.attributes ?? {};
  const cache = useQueryClient();
  const key = ['agent-memory', projectId];
  const { data } = useQuery({ queryKey: key, queryFn: () => agentsApi.memory(projectId) });
  const [picked, setPicked] = useState('');
  const [where, setWhere] = useState<string | null>(null);
  const keep = (next: Memory) => cache.setQueryData(key, next);
  const using = usingIt(attributes, data?.server);
  const able = ableTo(attributes);
  const turn = useMutation({ mutationFn: async (on: boolean) => {
    if (!on) return onSteps(withoutMemory(attributes, data!.server));
    const now = await agentsApi.setMemory(projectId);
    keep(now);
    const { id } = able.find((s) => s.id === picked) ?? able[able.length - 1];
    await onSteps(withMemory(attributes, id, now.server));
  } });
  const move = useMutation({ mutationFn: async (to: string) => { keep(await agentsApi.setMemory(projectId, to)); await onChanged(); }, onSuccess: () => setWhere(null) });
  const forget = useMutation({ mutationFn: async ({ person, fact }: { person: string; fact?: string }) => keep(await agentsApi.forget(projectId, person, fact)) });
  if (!data?.can) return null;
  const busy = turn.isPending || move.isPending || forget.isPending;
  const failed = turn.error ?? move.error ?? forget.error;
  const forgetAll = async (p: Memory['people'][number]) => {
    const about = who(p).replace(/^You/, 'you');
    if (await confirmDialog(`${p.facts.length === 1 ? 'The one fact' : `All ${p.facts.length} facts`} your agents remember about ${about} will be deleted. This can’t be undone. Answers of earlier runs stay in their history.`, { title: 'Delete everything about this person?', confirmLabel: 'Delete', destructive: true })) forget.mutate({ person: p.key });
  };
  return (
    <section aria-label="Memory" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <Brain className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <h3 className="font-semibold text-gray-900">Memory</h3>
        <p className="text-xs text-gray-500">What people tell it, such as their name or what they prefer, for next time. Each person in Slack or Teams has their own, and an agent only ever sees that of the person it is talking to.</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {using.length > 0 ? (
            <span>It remembers people, in {using.map((s) => `“${readable(s.id)}”`).join(', ')}. <button type="button" disabled={busy} onClick={() => turn.mutate(false)} className={LINK}>{turn.isPending ? 'Stopping…' : 'Stop'}</button></span>
          ) : !able.length ? <span className="text-gray-500">None of its steps can use tools, so it can’t remember people.</span> : (
            <>
              <span className="text-gray-500">It remembers nobody.</span>
              {able.length > 1 && <select aria-label="The step that remembers" value={picked || able[able.length - 1].id} onChange={(e) => setPicked(e.target.value)} className={`${INPUT_CLASS} !w-auto`}>{able.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}</select>}
              <button type="button" disabled={busy} onClick={() => turn.mutate(true)} className={`${BUTTON} inline-flex items-center gap-1.5`}>{turn.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Let it remember people</button>
            </>
          )}
        </div>
        {data.where !== null && (
          <div className="mt-3 border-t border-gray-100 pt-3">
            <h4 className="text-xs font-medium text-gray-700">What this project’s agents remember</h4>
            {data.problem ? <p role="alert" className="mt-1 text-red-700">{data.problem}</p> : !data.people.length ? <p className="mt-1 text-gray-500">Nothing yet.</p> : (
              <ul className="mt-1 divide-y divide-gray-100">
                {data.people.map((p) => (
                  <li key={p.key} className="py-1.5">
                    <div className="flex items-center justify-between gap-3"><span className="min-w-0 break-words font-medium text-gray-900">{who(p)}</span><button type="button" disabled={busy} onClick={() => void forgetAll(p)} aria-label={`Delete everything about ${who(p)}`} className={LINK}>Delete all</button></div>
                    <ul>
                      {p.facts.map((f) => (
                        <li key={f.id} className="flex items-center gap-2 text-gray-800">
                          <span className="min-w-0 break-words">{f.fact}</span><span className="whitespace-nowrap text-xs text-gray-500">{new Date(f.at * 1000).toLocaleDateString()}</span>
                          <button type="button" disabled={busy} onClick={() => forget.mutate({ person: p.key, fact: f.id })} aria-label={`Delete: ${f.fact}`} className="rounded p-0.5 text-gray-400 hover:bg-gray-100 hover:text-red-600 disabled:opacity-50"><Trash2 className="h-3.5 w-3.5" /></button>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
            {where === null ? (
              <p className="mt-2 text-xs text-gray-500">Kept in {place(data.where)}{data.here && ', which never goes to GitHub. Dagster+ needs a place online'}. <button type="button" disabled={busy} onClick={() => setWhere(data.here ? '' : data.where!)} className={LINK}>Change where</button></p>
            ) : (
              <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); move.mutate(where.trim()); }}>
                <input aria-label="Where to keep it" autoFocus value={where} onChange={(e) => setWhere(e.target.value)} placeholder="s3://my-bucket/agent_memory" className={`${INPUT_CLASS} !w-80`} />
                <button type="submit" disabled={busy} className={`${BUTTON} inline-flex items-center gap-1.5`}>{move.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Save</button>
                <button type="button" disabled={busy} onClick={() => { setWhere(null); move.reset(); }} className="text-sm text-gray-600 hover:underline">Cancel</button>
                <span className="basis-full text-xs text-gray-500">Amazon S3 (s3://), Google Cloud Storage (gs://) or Azure (az://). Empty: a folder of this project. What is remembered now isn’t moved along.</span>
              </form>
            )}
          </div>
        )}
        {failed && <p role="alert" className="mt-2 text-red-700">{friendlyError((failed as any)?.response?.data?.detail ?? (failed as Error).message).summary}</p>}
      </div>
    </section>
  );
}
