import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Users } from 'lucide-react';
import { canUseTools, giveTool, takeTool } from '@/lib/agentCanvas';
import { readable, stepsOf } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { INPUT_CLASS } from './AgentFields';

/** What a server's tools are called by, in front of an agent's list of allowed ones. */
const TOOL = 'ask_agents';
const BUTTON = 'whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const LINK = 'whitespace-nowrap text-xs font-medium text-primary hover:underline disabled:opacity-50';
const usesTool = (part: unknown) => JSON.stringify(part ?? null).includes(`"server_resource_key":"${TOOL}"`);

/** Whether other agents can ask this one, and whether it can ask them. Shows nothing until the project's library can do it. */
export function AgentAsking({ projectId, agents, agent, nameOf, onSteps, onPicture, onChanged }: {
  projectId: string; agents: ComponentInstance[]; agent: ComponentInstance; nameOf: (a: ComponentInstance) => string;
  onSteps: (steps: unknown[]) => Promise<void>; onPicture: () => void; onChanged: () => Promise<unknown>;
}) {
  const attributes = agent.attributes ?? {};
  const cache = useQueryClient();
  const { data } = useQuery({ queryKey: ['agent-asking', projectId, agent.id, JSON.stringify(attributes), agents.length], queryFn: () => agentsApi.asking(projectId, agent.id) });
  const [about, setAbout] = useState<string | null>(null);
  const [picked, setPicked] = useState('');
  const again = async () => { await onChanged(); await cache.invalidateQueries({ queryKey: ['agent-asking', projectId] }); };
  const offer = useMutation({ mutationFn: async (text: string | null) => { await agentsApi.setAsking(projectId, agent.id, { about: text, name: nameOf(agent) }); await again(); }, onSuccess: () => setAbout(null) });
  const steps = stepsOf(attributes);
  const using = steps.filter(usesTool);
  const able = steps.filter((s) => canUseTools(s) && s.op !== 'mcp_call' && !(s.op === 'plan' && !s.executor));
  const ask = useMutation({ mutationFn: async (on: boolean) => {
    const step = able.find((s) => s.id === picked) ?? able[able.length - 1];
    await onSteps((on ? giveTool(attributes, step.id, TOOL) : using.reduce((a, s) => takeTool(a, s.id, TOOL), attributes)).steps);
    await again();
  } });
  if (!data?.can) return null;
  const called = (id: string) => { const a = agents.find((x) => x.id === id); return a ? nameOf(a) : readable(id); };
  const there = data.others.filter((o) => o.about !== null);
  const busy = offer.isPending || ask.isPending;
  const failed = offer.error ?? ask.error;
  return (
    <section aria-label="Working with other agents" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <Users className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <h3 className="font-semibold text-gray-900">Working with other agents</h3>
        <p className="text-xs text-gray-500">One agent can ask another and use its answer. Each time is a run of its own, with its own receipt and its own limits.</p>
        <dl className="mt-2 divide-y divide-gray-100">
          <div className="grid gap-x-4 gap-y-0.5 py-1.5 sm:grid-cols-[16rem_1fr]">
            <dt className="text-gray-600">Others can ask it</dt>
            <dd className="min-w-0 break-words text-gray-900">
              {about !== null ? (
                <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (about.trim()) offer.mutate(about.trim()); }}>
                  <label htmlFor="asked-for" className="block text-xs text-gray-600">What should they come to it for? The others read this to decide.</label>
                  <textarea id="asked-for" rows={2} autoFocus value={about} onChange={(e) => setAbout(e.target.value)} placeholder="Questions about returns, shipping and gift wrapping" className={INPUT_CLASS} />
                  <span className="flex items-center gap-3">
                    <button type="submit" disabled={busy || !about.trim()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">{offer.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Save</button>
                    <button type="button" disabled={busy} onClick={() => { setAbout(null); offer.reset(); }} className="text-sm text-gray-600 hover:underline">Cancel</button>
                  </span>
                </form>
              ) : data.about !== null ? (
                <span>
                  Yes, for: {data.about}{' '}
                  <button type="button" disabled={busy} onClick={() => setAbout(data.about)} className={LINK}>Change</button>{' '}
                  <button type="button" disabled={busy} onClick={() => offer.mutate(null)} className={LINK}>{offer.isPending ? 'Stopping…' : 'Stop'}</button>
                  {data.asked_by.length > 0 && <span className="block text-xs text-gray-500">{data.asked_by.map(called).join(', ')} can ask it now.</span>}
                  {!data.takes_questions && <span className="block text-xs text-amber-700">It no longer reads what it is asked. Set “What goes in” to “Typed in when I run it”. <button type="button" onClick={onPicture} className={LINK}>Change it in the picture</button></span>}
                </span>
              ) : data.takes_questions ? (
                <span className="flex flex-wrap items-center gap-2"><span className="text-gray-500">No</span><button type="button" disabled={busy} onClick={() => setAbout('')} className={BUTTON}>Let others ask it</button></span>
              ) : (
                <span className="text-gray-500">No. It isn’t asked anything yet: set “What goes in” to “Typed in when I run it” first. <button type="button" onClick={onPicture} className={LINK}>Change it in the picture</button></span>
              )}
            </dd>
          </div>
          <div className="grid gap-x-4 gap-y-0.5 py-1.5 sm:grid-cols-[16rem_1fr]">
            <dt className="text-gray-600">It can ask the others</dt>
            <dd className="min-w-0 break-words text-gray-900">
              {using.length > 0 ? (
                <span>
                  {there.length ? `Yes: ${there.map((o) => called(o.component)).join(', ')}` : 'Yes, but no other agent can be asked right now'}{' '}
                  <button type="button" disabled={busy} onClick={() => ask.mutate(false)} className={LINK}>{ask.isPending ? 'Stopping…' : 'Stop'}</button>
                  <span className="block text-xs text-gray-500">In {using.map((s) => `“${readable(s.id)}”`).join(', ')}. It decides itself when to ask. Say so in its instructions if it should ask more often.</span>
                </span>
              ) : !there.length ? <span className="text-gray-500">No. Open the agent it should ask, and let others ask that one first.</span>
                : !able.length ? <span className="text-gray-500">No. None of its steps can use tools. Add “Ask the right agent” to its picture instead. <button type="button" onClick={onPicture} className={LINK}>Open the picture</button></span>
                  : (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-gray-500">No</span>
                      {able.length > 1 && <select aria-label="The step that may ask" value={picked || able[able.length - 1].id} onChange={(e) => setPicked(e.target.value)} className={`${INPUT_CLASS} !w-auto`}>{able.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}</select>}
                      <button type="button" disabled={busy} onClick={() => ask.mutate(true)} className={`${BUTTON} inline-flex items-center gap-1.5`}>{ask.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Let it ask {there.length === 1 ? called(there[0].component) : `${there.length} others`}</button>
                    </span>
                  )}
            </dd>
          </div>
        </dl>
        {failed && <p role="alert" className="mt-2 text-red-700">{friendlyError((failed as any)?.response?.data?.detail ?? (failed as Error).message).summary}</p>}
      </div>
    </section>
  );
}
