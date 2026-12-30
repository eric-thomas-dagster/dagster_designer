import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Play, ReceiptText } from 'lucide-react';
import { INPUT_TAG, isAsked } from '@/lib/agentTriggers';
import { friendlyError } from '@/lib/friendlyError';
import { openRun } from '@/lib/runLink';
import { agentsApi, type DeployedAgent } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { INPUT_CLASS } from './AgentFields';
import { AgentRules } from './AgentRules';

const said = (e: any): string => e?.response?.data?.detail ?? friendlyError(e?.message ?? String(e)).summary;
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';

/** A live agent's settings as its repository has them. They take a few seconds, and an agent written in Python has none. */
const useSettings = (projectId: string, agent: DeployedAgent) => useQuery({
  queryKey: ['deployed-agent-settings', projectId, agent.code_location, agent.name], queryFn: () => agentsApi.deployedSettings(projectId, agent.code_location, agent.name), staleTime: 5 * 60_000, retry: false,
});

/** What it may spend, reach and do by itself: to read, because changing it goes through its repository. */
export function DeployedRules({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const { data, isLoading, error } = useSettings(projectId, agent);
  if (isLoading) return <p role="status" className="text-sm text-gray-500">Reading its limits from its repository…</p>;
  if (!data) return error ? <p className="text-sm text-gray-600">Its limits couldn’t be read from its repository. {said(error)}</p> : null;
  return <AgentRules components={[]} agent={{ id: agent.name, attributes: data } as unknown as ComponentInstance} />;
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

/** Whether ratings reach the deployment's own receipt store, for a deployment that has one. */
export function ReceiptsLink({ projectId, location }: { projectId: string; location: string }) {
  const { data } = useQuery({ queryKey: ['deployed-receipts', projectId, location], queryFn: () => agentsApi.deployedReceipts(projectId, location), staleTime: 5 * 60_000, retry: false });
  const connect = useMutation({ mutationFn: () => agentsApi.connectReceipts(projectId, location), onSuccess: () => { window.dispatchEvent(new CustomEvent('designer:open-drafts')); } });
  if (!data?.store && !data?.connected) return null;
  return (
    <section aria-label="Receipt store" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4 text-sm">
      <ReceiptText className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-500" aria-hidden />
      {data.connected ? <p className="text-gray-700">Your ratings go to this deployment’s receipt store within about a minute, and ratings given elsewhere, like in Slack, show up here.</p> : (
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-gray-900">Connect your receipt store</h3>
          <p className="mt-0.5 text-gray-600">This deployment keeps receipts of what its agents look up. Connect it, and ratings you give here count there, ratings given elsewhere, like in Slack, show up here, and each receipt says what the agent looked up. It adds one sensor, which starts no runs.</p>
          <button type="button" disabled={connect.isPending} onClick={() => connect.mutate()} className={`mt-2 ${BUTTON}`}>{connect.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Draft this change</button>
          {connect.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(connect.error)}</p>}
        </div>
      )}
    </section>
  );
}
