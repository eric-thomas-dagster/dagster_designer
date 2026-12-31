import { useMemo } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { stepsOf, withDoer, type Step } from '@/lib/agentFlow';
import { fromSlack, openSlack } from '@/lib/agentSlack';
import { fromTeams, onlyConnection } from '@/lib/agentTriggers';
import { withWeb } from '@/lib/claudeStep';
import { DOERS, lookerOf, withLooker, withTicked } from '@/lib/doneBy';
import { isProgram, withSearch } from '@/lib/programStep';
import { FlowModel } from './AgentFlowEditor';
import { AgentLookups } from './AgentLookups';
import { EventFields, SlackInFields, useSlackConnection, withSource } from './AgentSlack';
import { firstModel } from './KnowledgeFields';
import { WhoDoesIt } from './WhoDoesIt';

type Settings = Record<string, any>;
const PLACES = { slack: 'Slack', teams: 'Microsoft Teams', asked: 'Nowhere yet, I ask it here' };

/** Handed to a program that can search the web, it starts without: anybody can ask it things, and what it knows is meant for them only. */
const offTheWeb = (was: Step, next: Step): Step => (DOERS[was.op] && was.op !== 'tool_use_loop' ? next
  : next.op === 'claude_code' ? { ...next, ...withWeb(next, false) } : isProgram(next.op) ? { ...next, ...withSearch(next, false) } : next) as Step;

/** What a chat bot needs to know from you: what it can look in, where people ask it, and who does the thinking. */
export function ChatBotSetup({ attributes: given, onChange }: { attributes: Settings; onChange: (change: (now: Settings) => Settings) => void }) {
  const components = useProjectStore((s) => s.currentProject?.components);
  const slack = useSlackConnection();
  const attributes = useMemo(() => openSlack(components ?? [], given), [components, given]);
  const step = stepsOf(attributes)[0];
  const place = fromSlack(attributes) ? 'slack' : fromTeams(attributes) ? 'teams' : 'asked';
  const from = (source: Settings) => onChange((now) => withSource(now, source, slack));
  const go = (to: string) => {
    if (to === place) return;
    from(to === 'slack' ? { kind: 'slack', connection: slack, channels: [], listens: 'mention' }
      : to === 'teams' ? { kind: 'event', event: 'teams', settings: onlyConnection(components, 'teams') } : { kind: 'asked' });
  };
  if (!step) return null;
  const setStep = (change: (now: Step) => Step) => onChange((now) => ({ ...now, steps: stepsOf(now).map((s) => (s.id === step.id ? change(s) : s)) }));
  return (
    <>
      <section aria-label="What it knows">
        <AgentLookups title="What does it know?" attributes={lookerOf(step)} onChange={(c) => setStep((s) => (['tool_use_loop', 'llm_call'].includes(s.op) ? withTicked(s, c) : ({ ...s, ...withLooker(s, c) } as Step)))} />
      </section>
      <section aria-label="Where people ask it">
        <h4 className="mb-1 text-sm font-medium text-gray-700">Where do people ask it?</h4>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {Object.entries(PLACES).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={place === id} onClick={() => go(id)}
              className={`rounded-md border px-2.5 py-1 text-xs ${place === id ? 'border-violet-500 bg-violet-50 font-medium text-violet-800' : 'border-gray-300 bg-white text-gray-700 hover:border-violet-300'}`}>{label}</button>
          ))}
        </div>
        {place === 'slack' && <SlackInFields value={attributes.source as any} onChange={from} />}
        {place === 'teams' && <EventFields value={attributes.source as any} attributes={attributes} onChange={from} />}
        {place === 'asked' && <p className="text-xs text-gray-500">You type a question each time you run it. You can connect Slack or Teams later.</p>}
      </section>
      <section aria-label="Who answers" className="space-y-3">
        <WhoDoesIt step={step} onChange={(next) => onChange((now) => withDoer(now, offTheWeb(step, next), firstModel(useProjectStore.getState().currentProject?.components ?? [])))} />
        <FlowModel attributes={attributes} onChange={(next) => onChange(() => next)} />
      </section>
    </>
  );
}
