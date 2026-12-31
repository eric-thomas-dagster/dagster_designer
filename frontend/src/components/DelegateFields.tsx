import { useProjectStore } from '@/hooks/useProject';
import { extractComponentId } from '@/lib/componentId';
import { readable } from '@/lib/agentFlow';
import { Instructions } from './AgentFields';

type Settings = Record<string, any>;

/** What the "Ask the right agent" step asks for, and whom it can pick from: every agent of the project that lets others ask it. */
export function DelegateFields({ step, set }: { step: Settings; set: (change: Settings) => void }) {
  const cards = useProjectStore((s) => s.currentProject?.components ?? []).filter((c) => extractComponentId(c.component_type) === 'agent_card').map((c) => c.attributes ?? {});
  return (
    <>
      <Instructions rows={3} label="What should it ask for?" value={step.task} onChange={(task) => set({ task })} />
      <p className="text-xs text-gray-500">What this step reads goes along with it.</p>
      {cards.length > 0
        ? <p className="text-xs text-gray-600">It picks one of: {cards.map((c) => String(c.name || readable(String(c.agent_id ?? '')))).join(', ')}</p>
        : <p className="text-xs text-amber-700">No agent can be asked yet. On the Agents page, open the one that should be asked and choose “Let others ask it”.</p>}
    </>
  );
}
