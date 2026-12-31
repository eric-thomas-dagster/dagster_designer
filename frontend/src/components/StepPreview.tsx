import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { INPUT, readable, readsFrom, stepsOf } from '@/lib/agentFlow';
import { outcomeOf } from '@/lib/agentTry';
import { useDockHeight } from '@/hooks/useDockHeight';
import type { AgentTry } from '@/services/api';
import { AnswerText } from './AgentAnswerView';
import { TryMark } from './AgentTry';

const nameOf = (id: string) => (id === INPUT ? 'What goes in' : readable(id));
const TAB = 'px-2.5 py-1 text-xs rounded-md';
const tab = (on: boolean) => `${TAB} ${on ? 'bg-primary/10 text-primary font-medium' : 'text-gray-600 hover:bg-gray-100'}`;

/** What a step of an agent read and what it answered: the panel under the map, for the agent's own picture. */
export function StepPreview({ attributes, picked, answers, input, from, missing, onClose }: {
  attributes: Record<string, any>;
  /** A step, or INPUT. */
  picked: string;
  answers: AgentTry['steps'];
  /** What the agent was given, when that's known. */
  input?: string | null;
  /** Which run this is, in a few words. */
  from?: string;
  /** Said for a step without an answer here. */
  missing: (step: string) => ReactNode;
  onClose: () => void;
}) {
  const step = stepsOf(attributes).find((s) => s.id === picked);
  const reads = step ? readsFrom(step) : [];
  const [side, setSide] = useState<'input' | 'output'>('output');
  const [one, setOne] = useState<string>();
  // A short answer takes only the room it needs, a long one up to the height that was dragged.
  const { height, onMouseDown } = useDockHeight();
  useEffect(() => { setOne(undefined); }, [picked]);
  // Going from step to step on the Input side stays there.
  const showing = side === 'input' && reads.length ? (one && reads.includes(one) ? one : reads.find((r) => r === INPUT || answers[r]?.text) ?? reads[0]) : picked;
  const answer = answers[showing];
  return (
    <section aria-label="Preview" style={{ maxHeight: height }} className="flex flex-shrink-0 flex-col border-t border-gray-200 bg-white shadow-[0_-2px_8px_rgba(0,0,0,0.04)]">
      <div onMouseDown={onMouseDown} className="h-1 cursor-row-resize bg-gray-100 transition-colors hover:bg-primary/40" />
      <div className="flex flex-shrink-0 items-center gap-2 border-b border-gray-200 px-3 py-1.5">
        {reads.length > 0 && <button type="button" aria-pressed={showing !== picked} onClick={() => setSide('input')} className={tab(showing !== picked)}>Input <span className="ml-0.5 text-gray-400">{reads.length}</span></button>}
        <button type="button" aria-pressed={showing === picked} onClick={() => setSide('output')} className={tab(showing === picked)}>Output</button>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-gray-500">
          <ChevronRight className="h-3 w-3 flex-shrink-0 text-gray-400" />
          <span className="truncate font-medium text-gray-900">{nameOf(showing)}</span>
          {answer && <><TryMark state={answer.state} /><span className="truncate">{outcomeOf(answer)}</span></>}
        </span>
        {from && <span className="flex-shrink-0 text-[11px] text-gray-500">{from}</span>}
        <button type="button" onClick={onClose} aria-label="Close the preview" title="Close" className="rounded p-1 text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
      </div>
      {showing !== picked && reads.length > 1 && (
        <div className="flex flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-gray-100 px-3 py-1">
          {reads.map((r) => <button key={r} type="button" aria-pressed={showing === r} onClick={() => setOne(r)} className={`whitespace-nowrap rounded px-2 py-0.5 text-[11px] ${showing === r ? 'bg-gray-100 text-gray-900' : 'text-gray-500 hover:bg-gray-50'}`}>{nameOf(r)}</button>)}
        </div>
      )}
      <div className="min-h-0 overflow-auto">
        {showing === INPUT ? (input ? <AnswerText key={INPUT} text={input} /> : <Said>What went in wasn’t kept with this run.</Said>)
          : !answer ? <Said>{missing(showing)}</Said>
            : answer.state === 'running' ? <Said>Working on it…</Said>
              : answer.state === 'skipped' ? <Said>Not needed this time: it went another way.</Said>
                : answer.state === 'failed' ? <Said><span className="text-red-700">{answer.error || 'It didn’t work.'}</span></Said>
                  : <>{answer.note && <p className="px-4 pt-3 text-xs text-amber-800">{answer.note}</p>}<AnswerText key={showing} text={answer.text ?? ''} cut={answer.cut} /></>}
      </div>
    </section>
  );
}

const Said = ({ children }: { children: ReactNode }) => <div className="px-4 py-8 text-center text-xs text-gray-600">{children}</div>;
