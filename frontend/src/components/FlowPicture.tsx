import { outputName, postedStep } from '@/lib/agentSends';
import { MessageSquare, Plug, Wrench, Zap } from 'lucide-react';
import type { AgentTry } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { flowPicture, INPUT, readable, stepsOf } from '@/lib/agentFlow';
import { plainName, usesOn } from '@/lib/agentCanvas';
import { fromSlack, openSlack } from '@/lib/agentSlack';
import { eventOf, fromTeams, isAsked, teamsAnswer } from '@/lib/agentTriggers';

import { TryMark } from './AgentTry';

const W = 124;
const H = 38;
const COLUMN = W + 40;
const GAP = 10;
const CALL = 24;
const SLACK = 'gap-1 border-emerald-300 bg-emerald-50 text-emerald-900';
const ICON = <MessageSquare className="h-3 w-3 flex-shrink-0" aria-hidden />;

/**
 * The steps from left to right, with a line from each to whatever reads it. Click one to open it.
 * What a step may call hangs under it on a dotted line: it's used when needed, and nothing flows from it. What it signs in with is on a plain one.
 */
export function FlowPicture({ attributes, open, onOpen, drawn = false, tried }: {
  attributes: Record<string, any>; open: number | null; onOpen?: (index: number) => void;
  /** Appears a step at a time, as if somebody is drawing it. */
  drawn?: boolean;
  /** How each step did in a try. */
  tried?: AgentTry['steps'];
}) {
  const components = useProjectStore((s) => s.currentProject?.components);
  const agent = openSlack(components ?? [], attributes);
  const steps = stepsOf(agent);
  const slackIn = fromSlack(agent);
  const event = eventOf(agent);
  const teams = fromTeams(agent);
  const used: number[] = [H + GAP];
  const placed = flowPicture(steps).map((p, i) => {
    const calls = usesOn(components ?? [], agent, steps[i]);
    const y = used[p.column] ?? 0;
    used[p.column] = y + H + GAP + calls.length * CALL;
    return { ...p, calls, x: p.column * COLUMN, y };
  });
  const at = new Map([[INPUT, { x: 0, y: 0 }], ...placed.map((p) => [p.id, p] as const)] as [string, { x: number; y: number }][]);
  const answers = placed.find((p) => p.id === (teams ? teamsAnswer(agent, steps) : postedStep(agent)));
  // In a column of its own, level with the step it posts.
  const reply = answers ? { x: Math.max(...placed.map((p) => p.x)) + COLUMN, y: answers.y } : null;
  const width = Math.max(...[...at.values()].map((p) => p.x), reply?.x ?? 0) + W + 18;
  const height = Math.max(...used.filter(Boolean)) - GAP;
  const box = 'absolute flex items-center rounded-md border px-2 text-left text-xs leading-tight';
  const come = (i: number) => (drawn ? { animation: 'agent-step-in 350ms ease-out both', animationDelay: `${i * 350}ms` } : {});
  const anyCalls = placed.some((p) => p.calls.some((c) => !c.connection));
  return (
    <div className="overflow-x-auto rounded-md border border-gray-200 bg-gray-50 p-3" role="group" aria-label="How the steps fit together">
      <div className="relative" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden className="absolute inset-0 text-gray-400">
          {placed.flatMap((p, i) => p.reads.map((from) => {
            const a = at.get(from)!;
            const [x1, y1, x2, y2] = [a.x + W, a.y + H / 2, p.x - 4, p.y + H / 2];
            // A line that skips a column turns in the last gap, so it doesn't look like it comes from a step in between.
            const turn = p.x - 15;
            return (
              <g key={`${from}>${p.id}`} style={come(i + 1)} fill="none" stroke="currentColor" strokeWidth={1.5}>
                <path d={`M${x1},${y1} H${turn - 6} C${turn},${y1} ${turn},${y2} ${turn + 6},${y2} H${x2}`} />
                <path d={`M${x2 - 4},${y2 - 4} L${x2},${y2} L${x2 - 4},${y2 + 4}`} />
              </g>
            );
          }))}
          {answers && reply && (
            <path fill="none" style={come(placed.length + 1)} stroke="currentColor" strokeWidth={1.5} d={`M${answers.x + W},${reply.y + H / 2} H${reply.x - 4} m-4,-4 l4,4 l-4,4`} />
          )}
          {placed.flatMap((p, at) => p.calls.map((c, i) => (
            <path key={`${p.id}:${c.name}`} style={come(at + 1)} fill="none" className={c.connection ? 'text-teal-500' : 'text-violet-400'} stroke="currentColor" strokeWidth={c.connection ? 1 : 1.5} strokeDasharray={c.connection ? undefined : '2 3'}
              d={`M${p.x + 8},${p.y + H + (i ? i * CALL - CALL / 2 + 2 : 0)} V${p.y + H + i * CALL + CALL / 2 + 2} H${p.x + 18}`} />
          )))}
        </svg>
        <div className={`${box} ${slackIn || event ? SLACK : 'border-gray-300 bg-gray-100 text-gray-600'}`} style={{ left: 0, top: 0, width: W, height: H }}>{slackIn ? <>{ICON} A Slack message</> : event ? <><Zap className="h-3 w-3 flex-shrink-0" aria-hidden /> {event.box}</> : isAsked(agent) ? 'What you type in' : 'What goes in'}</div>
        {reply && <div className={`${box} ${SLACK}`} style={{ left: reply.x, top: reply.y, width: W, height: H, ...come(placed.length + 1) }}>{ICON} {teams ? 'Reply in Teams' : outputName(agent, slackIn)}</div>}
        {placed.map((p, i) => (
          <button key={p.id} type="button" onClick={() => onOpen?.(i)} disabled={!onOpen} title={readable(p.id)} style={{ left: p.x, top: p.y, width: W, height: H, ...come(i + 1) }}
            className={`${box} bg-white text-gray-900 hover:border-violet-400 ${open === i ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-300'}`}>
            <span className="line-clamp-2 break-words">{readable(p.id)}</span>
            {tried?.[p.id] && <span className="absolute -right-1.5 -top-1.5 rounded-full border border-gray-200 bg-white p-0.5"><TryMark state={tried[p.id].state} /></span>}
          </button>
        ))}
        {placed.flatMap((p, at) => p.calls.map(({ name, connection }, i) => (
          <span key={`${p.id}:${name}`} title={`${readable(p.id)} ${connection ? 'connects with' : 'can use'} ${name}`} style={{ left: p.x + 18, top: p.y + H + i * CALL + 4, width: W, height: CALL - 4, ...come(at + 1) }}
            className={`absolute flex items-center gap-1 rounded-full px-1.5 text-[11px] ${connection ? 'bg-teal-50 text-teal-800' : 'bg-violet-50 text-violet-800'}`}>{connection ? <Plug className="h-3 w-3 flex-shrink-0" aria-hidden /> : <Wrench className="h-3 w-3 flex-shrink-0" aria-hidden />}<span className="truncate">{plainName(name)}</span></span>
        )))}
      </div>
      {anyCalls && <p className="mt-2 text-[11px] text-gray-500">Dotted: it can use this when it needs to.</p>}
    </div>
  );
}
