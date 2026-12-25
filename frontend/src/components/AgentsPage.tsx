import { useState } from 'react';
import { Bot, ListOrdered, Pencil, Sparkles, Workflow } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isAgentFlow, readable, stepsOf } from '@/lib/agentFlow';
import { AGENT_STARTERS, EMPTY_AGENT, isOneAgent, ONE_AGENT, type AgentStarter } from '@/lib/agentStarters';
import type { ComponentInstance } from '@/types';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { FlowPicture } from './FlowPicture';

const CARD = 'rounded-lg border border-gray-200 bg-white p-4 text-left hover:border-violet-300 hover:shadow-sm';

/** The agents in this project, each with a picture of its steps, and the ready-made ones to start from. */
export function AgentsPage({ onEdit, onShowOnMap }: { onEdit: (component: ComponentInstance) => void; onShowOnMap: () => void }) {
  const { currentProject } = useProjectStore();
  const [starting, setStarting] = useState<AgentStarter | 'describe' | 'canvas' | null>(null);
  if (!currentProject) return <div className="p-8 text-center text-sm text-gray-500">Open a project to build an agent.</div>;

  const agents = currentProject.components.filter((c) => isAgentFlow(c.component_type));
  return (
    <div className="h-full overflow-y-auto bg-gray-50">
      <div className="space-y-6 px-8 py-6">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Agents</h2>
          <p className="mt-1 text-sm text-gray-500">Let one agent work it out by itself, or set the steps and their order (an agentic pipeline). Either can read what's in this project, and every answer is saved.</p>
        </div>

        {agents.length > 0 && (
          <section aria-label="In this project">
            <h3 className="mb-2 text-sm font-semibold text-gray-900">In this project</h3>
            <ul className="space-y-3">
              {agents.map((agent) => {
                const name = readable(String(agent.attributes?.asset_name_prefix || agent.label || agent.id));
                return (
                  <li key={agent.id} className="rounded-lg border border-gray-200 bg-white p-4">
                    <div className="mb-3 flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-900">{name}</span>
                      <button type="button" onClick={onShowOnMap} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Workflow className="h-3.5 w-3.5" /> Show on the map</button>
                      <button type="button" onClick={() => onEdit(agent)} aria-label={`Edit ${name}`} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Pencil className="h-3.5 w-3.5" /> Edit</button>
                    </div>
                    <FlowPicture steps={stepsOf(agent.attributes ?? {})} open={null} onOpen={() => onEdit(agent)} />
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section aria-label="Start a new one">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Start a new one</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {([[ONE_AGENT, Bot], [EMPTY_AGENT, ListOrdered]] as const).map(([s, Icon]) => (
              <button key={s.id} type="button" onClick={() => setStarting(s)} className={CARD}>
                <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Icon className="h-4 w-4 text-violet-600" /> {s.title}</span>
                <span className="mt-0.5 block text-xs text-gray-500">{s.description}</span>
              </button>
            ))}
            <button type="button" onClick={() => setStarting('canvas')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Workflow className="h-4 w-4 text-violet-600" /> Draw it</span>
              <span className="mt-0.5 block text-xs text-gray-500">Drag steps onto a canvas, join them, and drop on the things they can use.</span>
            </button>
            <button type="button" onClick={() => setStarting('describe')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><Sparkles className="h-4 w-4 text-violet-600" /> Describe it</span>
              <span className="mt-0.5 block text-xs text-gray-500">Say what it should do in your own words, and AI sets it up.</span>
            </button>
          </div>
        </section>

        <section aria-label="Ready-made agents">
          <h3 className="text-sm font-semibold text-gray-900">Or start from a ready-made one</h3>
          <p className="mb-2 mt-0.5 text-xs text-gray-500">Pick one to look inside. You can change what goes in, its instructions and its steps before you add it.</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {AGENT_STARTERS.map((s) => (
              <button key={s.id} type="button" onClick={() => setStarting(s)} className={CARD}>
                <span className="block text-sm font-medium text-gray-900">{s.title}</span>
                <span className="mb-2 mt-0.5 block text-xs text-gray-500">{s.description}</span>
                <span className="block text-xs text-violet-700">{isOneAgent(s) ? 'One agent' : `Pipeline: ${stepsOf(s.settings).map((step) => readable(step.id)).join(' → ')}`}</span>
              </button>
            ))}
          </div>
        </section>
      </div>

      {starting && <AgentPipelineBuilder startWith={starting === 'describe' ? null : starting === 'canvas' ? EMPTY_AGENT : starting} onCanvas={starting === 'canvas'} onClose={() => setStarting(null)} onAdded={onShowOnMap} />}
    </div>
  );
}
