import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { INPUT, stepsOf } from '@/lib/agentFlow';
import { isSaved } from '@/lib/agentCanvas';
import { ASSETS_RAN_EVENT } from '@/lib/runResult';
import { agentsApi, type AgentLastRun } from '@/services/api';
import { AgentDrawing } from './AgentCanvas';
import { madeBy } from './AgentRun';
import { StepPreview } from './StepPreview';

type Settings = Record<string, any>;
export const whenItRan = (last: AgentLastRun) => `Ran ${new Date(last.at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
/** What the agent was given in a run: what was typed for it, or its own text. */
export const givenTo = (attributes: Settings, typed?: string | null): string | null =>
  typed || ((attributes.source?.kind ?? 'literal') === 'literal' ? String(attributes.source?.text ?? '') : attributes.source?.kind === 'upstream_asset' ? `The rows of ${attributes.source.upstream_asset_key}` : null) || null;

/** The last run of an agent on this computer; null when it never ran. Read again when something finishes. */
export function useLastRun(projectId: string | undefined, attributes: Settings, enabled = true) {
  const name = String(attributes.asset_name_prefix ?? '');
  const made = madeBy(attributes);
  const { data, refetch } = useQuery({
    queryKey: ['agent-last-run', projectId, name, made], queryFn: () => agentsApi.lastRun(projectId!, name, made, attributes.run_input_tag),
    enabled: enabled && !!projectId && !!name && made.length > 0, staleTime: 10_000,
    // Dagster starts after the project is opened. Later runs can come from a schedule or from Claude, which nothing here hears of.
    refetchInterval: (q) => (q.state.data?.ready === false ? 4_000 : 15_000),
  });
  useEffect(() => {
    const again = () => void refetch();
    window.addEventListener(ASSETS_RAN_EVENT, again);
    return () => window.removeEventListener(ASSETS_RAN_EVENT, again);
  }, [refetch]);
  return data?.last ?? null;
}

/** An agent's picture. A click on a step shows what it read and what it answered, underneath. `openLast`: its last answer is there to begin with. `under`: shown below the picked step. */
export function AgentLook({ attributes, last, openLast, under }: { attributes: Settings; last: AgentLastRun | null; openLast?: boolean; under?: (step: string, last: AgentLastRun) => ReactNode }) {
  const [chosen, setPicked] = useState<string | null>();
  const said = openLast ? stepsOf(attributes).filter((s) => last?.steps[s.id]?.text).pop()?.id : undefined;
  const picked = chosen === undefined ? said ?? null : chosen;
  const there = picked === INPUT || stepsOf(attributes).some((s) => s.id === picked);
  return (
    <>
      <AgentDrawing attributes={attributes} tried={last?.steps} picked={picked} onPick={(id) => setPicked(id === picked ? null : id)} />
      {picked && there && (
        <div className="mt-2 overflow-hidden rounded-md border border-gray-200">
          <StepPreview attributes={attributes} picked={picked} answers={last?.steps ?? {}} input={givenTo(attributes, last?.input)} from={last ? whenItRan(last) : undefined} onClose={() => setPicked(null)}
            missing={(id) => (!last ? 'It hasn’t run yet. Run it to see what this step says.' : isSaved(attributes, id) || !attributes.outputs ? 'This step didn’t run in the last run.' : 'This step’s answer isn’t saved when it runs. Open it with Edit to save it, or to try the agent and see every step.')} />
        </div>
      )}
      {under && last && picked && there && picked !== INPUT && under(picked, last)}
    </>
  );
}
