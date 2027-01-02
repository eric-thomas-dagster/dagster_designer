import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MessageCircle, Play, ReceiptText } from 'lucide-react';
import { cantChat, live } from '@/lib/agentChat';
import { readable } from '@/lib/agentFlow';
import { INPUT_TAG, isAsked } from '@/lib/agentTriggers';
import { friendlyError } from '@/lib/friendlyError';
import { openDrafts } from '@/lib/livePlace';
import { openRun } from '@/lib/runLink';
import { agentsApi, automationsApi, type DeployedAgent } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { AgentChat } from './AgentChat';
import { INPUT_CLASS } from './AgentFields';
import { AgentRules } from './AgentRules';
import { RateAnswer, useRatings } from './RateAnswer';

const said = (e: any): string => e?.response?.data?.detail ?? friendlyError(e?.message ?? String(e)).summary;
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';

/** A live agent's settings as its repository has them. They take a few seconds, and an agent written in Python has none. */
export const useSettings = (projectId: string, agent: DeployedAgent) => useQuery({
  queryKey: ['deployed-agent-settings', projectId, agent.code_location, agent.name], queryFn: () => agentsApi.deployedSettings(projectId, agent.code_location, agent.name), staleTime: 5 * 60_000, retry: false,
});

/** What it may spend, reach and do by itself. A change goes through its repository, so it becomes a draft. */
export function DeployedRules({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const { data, isLoading, error } = useSettings(projectId, agent);
  if (isLoading) return <p role="status" className="text-sm text-gray-500">Reading its limits from its repository…</p>;
  if (!data) return error ? <p className="text-sm text-gray-600">Its limits couldn’t be read from its repository. {said(error)}</p> : null;
  const save = async (policy: Record<string, any>) => {
    const { policy: _before, ...rest } = data;
    await agentsApi.draftDeployed(projectId, { code_location: agent.code_location, agent: agent.name, attributes: Object.keys(policy).length ? { ...rest, policy } : rest });
    openDrafts();
  };
  return <AgentRules components={[]} agent={{ id: agent.name, attributes: data } as unknown as ComponentInstance} onSave={save} saves="Save as a draft" />;
}

/** Runs the live agent, on what you type if it takes that. Only for one whose settings are known: something else, like a message in Slack, may have to start it. */
export function RunDeployed({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const { data } = useSettings(projectId, agent);
  const refresh = useQueryClient();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const asks = !!data && isAsked(data);
  const run = useMutation({
    mutationFn: () => agentsApi.runDeployed(projectId, { code_location: agent.code_location, agent: agent.name, input: asks ? input.trim() : '', input_tag: data?.run_input_tag || INPUT_TAG }),
    onSuccess: () => { setOpen(false); setInput(''); void refresh.invalidateQueries({ queryKey: ['deployed-agent-last-run', projectId, agent.code_location, agent.name] }); },
  });
  if (!data || JSON.stringify(data).includes('{tag.')) return null;
  return (
    <div className="relative">
      <button type="button" aria-expanded={open} onClick={() => { setOpen(!open); run.reset(); }} className={BUTTON}><Play className="h-3.5 w-3.5" /> Run it</button>
      {run.data && !open && <p role="status" className="absolute right-0 top-full z-20 mt-1 whitespace-nowrap rounded-md border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-600 shadow">It’s running on Dagster+. <button type="button" onClick={() => openRun(run.data!)} className="text-primary underline">Watch the run</button></p>}
      {open && (
        <form aria-label="Run it on Dagster+" onSubmit={(e) => { e.preventDefault(); run.mutate(); }} className="absolute right-0 top-full z-20 mt-1 w-96 max-w-[90vw] space-y-2 rounded-lg border border-gray-200 bg-white p-3 text-sm shadow-lg">
          {asks && <><label htmlFor="run-deployed" className="font-medium text-gray-900">What should it work on?</label><textarea id="run-deployed" rows={3} autoFocus value={input} disabled={run.isPending} onChange={(e) => setInput(e.target.value)} className={INPUT_CLASS} /></>}
          <p className="text-gray-700">This is the live agent. It runs on Dagster+, costs what a run costs, and sends and saves what it normally does.</p>
          <div className="flex gap-2">
            <button type="submit" disabled={run.isPending || (asks && !input.trim())} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-primary-foreground hover:bg-accent disabled:opacity-50">{run.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{run.isPending ? 'Starting it…' : 'Run it'}</button>
            <button type="button" disabled={run.isPending} onClick={() => setOpen(false)} className="rounded-md border border-gray-300 px-3 py-1.5 text-gray-700 hover:bg-gray-50">Cancel</button>
          </div>
          {run.error && <p role="alert" className="text-xs text-red-700">{said(run.error)}</p>}
        </form>
      )}
    </div>
  );
}

/** Talks to the live agent. Only for one that works on what a person types. */
export function ChatDeployed({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const { data } = useSettings(projectId, agent);
  const ratings = useRatings(projectId);
  const cantRate = useCantRate(projectId, agent);
  const [open, setOpen] = useState(false);
  if (!data || cantChat(data, true)) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={BUTTON}><MessageCircle className="h-3.5 w-3.5" /> Chat</button>
      {open && <AgentChat projectId={projectId} agent={`${agent.code_location}/${agent.name}`} name={readable(agent.name)} talk={live(projectId, agent, data.run_input_tag)} onClose={() => setOpen(false)}
        about="This is the live agent. Every answer is a run on Dagster+, so it takes a little longer and costs what a run costs. It also sends and saves what it normally does."
        under={(a) => !cantRate && <RateAnswer small projectId={projectId} runId={a.id!} asset={agent.assets[0]} rating={ratings?.[agent.assets[0]]?.[a.id!]} />} />}
    </>
  );
}

/** The receipt store of its code location, whether this agent writes in it, and whether something there keeps a rating. */
const useReceipts = (projectId: string, agent?: DeployedAgent) => useQuery({
  queryKey: ['deployed-receipts', projectId, agent?.code_location, agent?.name], queryFn: () => agentsApi.deployedReceipts(projectId, agent!.code_location, agent!.assets), enabled: !!agent, staleTime: 60_000, retry: false,
});

/** Whether a rating given here would go nowhere. 'checking' until it's known; when that fails, a click says what is wrong. */
export const useCantRate = (projectId: string, agent?: DeployedAgent) => {
  const { data, isLoading } = useReceipts(projectId, agent);
  return isLoading ? 'checking' : !!data && (!data.receipts || !data.rates);
};

/** Whether a live agent's answers can be rated, and what is missing for it: all of it parts of the component library. */
export function ReceiptsLink({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const client = useQueryClient();
  const at = agent.code_location;
  const { data } = useReceipts(projectId, agent);
  const off = data?.sensor && !data.sensor.on ? data.sensor.name : null;
  const missing = !!data && (!data.sensor || !data.receipts || !data.rates);
  const act = useMutation<unknown>({
    mutationFn: () => (missing ? agentsApi.setUpReceipts(projectId, at, agent.name) : automationsApi.turn(projectId, { kind: 'sensor', name: off!, code_location: at }, true)),
    onSuccess: () => { if (missing) window.dispatchEvent(new CustomEvent('designer:open-drafts')); else void client.invalidateQueries({ queryKey: ['deployed-receipts', projectId] }); },
  });
  if (!data) return null;
  return (
    <section aria-label="Receipts and ratings" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4 text-sm">
      <ReceiptText className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-500" aria-hidden />
      {!missing && !off ? <p className="text-gray-700">Its answers can be rated. Ratings go in this deployment’s receipt store, and those given elsewhere, like in Slack, show up here too. Each rating given here is one short run.</p> : (
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-gray-900">{missing ? 'Set up ratings' : 'Ratings are kept, but not shown yet'}</h3>
          <p className="mt-0.5 text-gray-600">{missing
            ? `${[!data.receipts && 'This agent doesn’t write receipts yet', !data.rates && 'nothing here can keep a rating yet', !data.sensor && 'nothing says how it was rated yet'].filter(Boolean).join(', and ').replace(/^n/, 'N')}. This adds what is missing to its project, with standard parts of the component library. You see the change before anything is sent.`
            : 'The receipt store’s own sensor is off. Turn it on to see ratings here within about a minute. It starts no runs.'}</p>
          <button type="button" disabled={act.isPending} onClick={() => act.mutate()} className={`mt-2 ${BUTTON}`}>{act.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {missing ? 'Draft this change' : 'Turn it on'}</button>
          {act.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(act.error)}</p>}
        </div>
      )}
    </section>
  );
}
