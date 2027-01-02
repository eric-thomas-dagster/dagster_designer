import { useState } from 'react';
import { BookOpenCheck, Bot, CalendarClock, ListOrdered, Sparkles, Workflow } from 'lucide-react';
import { useAgentTemplates } from '@/hooks/useAgentTemplates';
import { readable, stepsOf } from '@/lib/agentFlow';
import { takeWantedTask } from '@/lib/agentLink';
import { EMPTY_AGENT, isOneAgent, ONE_AGENT, type AgentStarter } from '@/lib/agentStarters';
import type { From } from '@/lib/claudeTask';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { ClaudeTaskDialog } from './ClaudeTaskDialog';
import { SkillDialog } from './SkillDialog';

const CARD = 'flex flex-col items-start rounded-lg border border-gray-200 bg-white p-4 text-left hover:border-violet-300 hover:shadow-sm';

/** The ways to make an agent, here or on Dagster+. `start` are the choices, `windows` what opens when one is picked. */
export function useNewAgent(onAdded: () => void) {
  const starters = useAgentTemplates().filter((s) => s.featured);
  const [starting, setStarting] = useState<AgentStarter | 'describe' | 'canvas' | null>(null);
  const [skill, setSkill] = useState(false);
  const [bringing, setBringing] = useState<From | null>(takeWantedTask);
  const start = (
    <>
        <section aria-label="Ready-made agents">
          <h3 className="text-sm font-semibold text-gray-900">Start from a ready-made one</h3>
          <p className="mb-2 mt-0.5 text-xs text-gray-500">Pick one to look inside. You can change all of it before you add it. <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'templates' }))} className="text-primary hover:underline">See more on the Templates page</button></p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {starters.map((s) => (
              <button key={s.id} type="button" onClick={() => setStarting(s)} className={CARD}>
                <span className="block text-sm font-medium text-gray-900">{s.title}</span>
                <span className="mb-2 mt-0.5 block text-xs text-gray-500">{s.description}</span>
                <span className="block text-xs text-violet-700">{isOneAgent(s) ? 'One agent' : `Pipeline: ${stepsOf(s.settings).map((step) => readable(step.id)).join(' → ')}`}</span>
              </button>
            ))}
          </div>
        </section>

        <section aria-label="Start a new one">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Start from nothing</h3>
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

        <section aria-label="Bring one over">
          <h3 className="mb-2 text-sm font-semibold text-gray-900">Bring over something you have</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button type="button" onClick={() => setBringing('claude')} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><CalendarClock className="h-4 w-4 text-violet-600" /> Bring over a scheduled task</span>
              <span className="mt-0.5 block text-xs text-gray-500">Turn a scheduled task from Claude, ChatGPT, Gemini or Mistral Vibe into an agent here: every run is kept, its answer can be checked, and you hear when it goes wrong.</span>
            </button>
            <button type="button" onClick={() => setSkill(true)} className={CARD}>
              <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><BookOpenCheck className="h-4 w-4 text-violet-600" /> Bring over a skill</span>
              <span className="mt-0.5 block text-xs text-gray-500">Turn a skill you wrote for Claude into an agent here: try it on examples, improve it, compare AIs, and run it by itself.</span>
            </button>
          </div>
        </section>
    </>
  );
  const windows = (
    <>
      {skill && <SkillDialog onClose={() => setSkill(false)} onReady={(starter) => { setSkill(false); setStarting(starter); }} />}
      {bringing && <ClaudeTaskDialog from={bringing} onClose={() => setBringing(null)} onReady={(starter) => { setBringing(null); setStarting(starter); }} />}
      {starting && <AgentPipelineBuilder startWith={starting === 'describe' ? null : starting === 'canvas' ? EMPTY_AGENT : starting} onCanvas={starting === 'canvas'} onClose={() => setStarting(null)} onAdded={onAdded} />}
    </>
  );
  return { start, windows, setBringing };
}

export const HowAgentsWork = () => (
    <details className="mt-2 max-w-3xl text-sm text-gray-600">
      <summary className="cursor-pointer text-primary hover:underline">How agents work</summary>
      <h4 className="mt-3 font-medium text-gray-900">Why they have a picture here, and boxes on the map too</h4>
      <div className="mt-1.5 grid gap-3 sm:grid-cols-2">
        <p className="rounded-md border border-violet-200 bg-white p-3"><b className="block text-gray-900">Here: how the agent thinks</b>Its steps, the choices it can make, what it repeats, and the tools it may use. Which way it goes can be different each time.</p>
        <p className="rounded-md border border-blue-200 bg-white p-3"><b className="block text-gray-900">On the map: what your project makes</b>The answers it saves, next to your tables and files. What is made from what is always the same, so Dagster can schedule it, check it and keep its history.</p>
      </div>
      <h4 className="mt-3 font-medium text-gray-900">One step with good instructions, or several steps?</h4>
      <div className="mt-1.5 rounded-md border border-gray-200 bg-white p-3">
        <p><b className="text-gray-900">Start with one.</b> For most things it is enough, and the easiest to change. Split something off when you can say why:</p>
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5">
          <li>It must always happen, or never without your approval. An instruction is a request; a step always runs.</li>
          <li>It needs no AI, such as fetching, filtering or saving. Then it costs nothing and does the same thing every time.</li>
          <li>It has to be done for many things. A step for each one doesn’t skip any.</li>
          <li>It goes wrong often. You can see that step’s answer, and run only that one again.</li>
          <li>It is easy. A cheaper model can do it.</li>
        </ul>
      </div>
    </details>
  );
