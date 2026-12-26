import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Plug, Workflow } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { readable } from '@/lib/agentFlow';
import { agentsApi, type DeployedAgent } from '@/services/api';
import { AgentDrawing } from './AgentCanvas';
import { AgentAnswers } from './AgentTry';

/** The agent's picture, with what each step did the last time it ran. */
function Drawing({ agent, projectId }: { agent: DeployedAgent; projectId: string }) {
  const attributes = useMemo(() => ({ asset_name_prefix: agent.name, source: agent.source ?? {}, steps: agent.steps }), [agent]);
  const { data: last } = useQuery({
    queryKey: ['deployed-agent-last-run', projectId, agent.code_location, agent.name], queryFn: () => agentsApi.deployedLastRun(projectId, agent.assets),
    staleTime: 60_000, enabled: agent.assets.length > 0,
  });
  const ran = last ? agent.steps.map((s) => String(s.id)).filter((id) => last.steps[id]) : [];
  const cost = ran.reduce((sum, id) => sum + (last!.steps[id].cost ?? 0), 0);
  return (
    <>
      <AgentDrawing attributes={attributes} tried={last?.steps} />
      {last && ran.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-gray-600 hover:text-gray-900">
            Last ran {new Date(last.at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{cost > 0 && `, for $${cost.toFixed(cost < 0.01 ? 4 : 2)}`}. See what each step answered
          </summary>
          <div className="mt-2"><AgentAnswers ids={ran} answers={last.steps} /></div>
        </details>
      )}
    </>
  );
}

/** The agents that run in a Dagster+ deployment, drawn from what their assets say about them. */
export function DeployedAgents({ projectId, onShowOnMap }: { projectId: string; onShowOnMap: () => void }) {
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['deployed-agents', projectId], queryFn: () => agentsApi.deployed(projectId), staleTime: 60_000 });
  const agents = data?.agents ?? [];
  return (
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="space-y-4 px-8 py-6">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Agents</h2>
          <p className="mt-1 text-sm text-gray-500">The agents running in this Dagster+ deployment. Each box below is one agent, separate from the others.</p>
        </div>
        {isLoading && <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Asking Dagster+…</p>}
        {error && <p role="alert" className="text-sm text-red-700">{friendlyError((error as Error).message).summary} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
        {data && !agents.length && <p className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-600">There are no agents in this deployment yet. Build one in a project on this computer, then choose “Publish to Dagster+”.</p>}
        <ul className="space-y-3">
          {agents.map((a) => (
            <li key={`${a.code_location}/${a.name}`} className="rounded-lg border border-gray-200 bg-white p-4">
              <div className="mb-3 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-sm font-medium text-gray-900">{readable(a.name)}</h3>
                  <p className="truncate text-xs text-gray-500">Agent with {a.steps.length} step{a.steps.length === 1 ? '' : 's'}, in {a.code_location}</p>
                </div>
                <button type="button" onClick={onShowOnMap} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Workflow className="h-3.5 w-3.5" /> Show on the map</button>
              </div>
              {!!a.uses?.length && (
                <ul aria-label="Connections it uses" className="mb-2 flex flex-wrap gap-1.5">
                  {a.uses.map((name) => <li key={name} title={`Uses ${name}`} className="inline-flex items-center gap-1 rounded-full border border-teal-300 bg-teal-50 px-2 py-0.5 text-[11px] text-teal-800"><Plug className="h-3 w-3" aria-hidden />{name}</li>)}
                </ul>
              )}
              <Drawing agent={a} projectId={projectId} />
              {!a.complete && <p className="mt-2 text-xs text-gray-500">Only the steps that save a result are shown. Upgrade its component library and publish it again to see every step, choice and tool.</p>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
