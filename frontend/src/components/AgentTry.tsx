import { readAnswer } from '@/lib/agentAnswer';
import { Answer as Laid } from './AgentAnswerView';
import { useEffect, useRef, useState, type Ref } from 'react';
import { Check, Loader2, Minus, Play, Square, X } from 'lucide-react';
import { flowProblem, readable, stepsOf } from '@/lib/agentFlow';
import { outcomeOf, tryNeeds, type Trying } from '@/lib/agentTry';
import type { AgentTry } from '@/services/api';

type State = AgentTry['steps'][string]['state'];
/** How a step is doing, also shown on its box. */
export function TryMark({ state }: { state: State }) {
  if (state === 'running') return <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin text-violet-600" aria-label="Working" />;
  if (state === 'failed') return <X className="h-3.5 w-3.5 flex-shrink-0 text-red-600" aria-label="Didn't work" />;
  if (state === 'skipped') return <Minus className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" aria-label="Not needed" />;
  return <Check className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600" aria-label="Done" />;
}

/** Runs the agent as it is on screen, and shows what every step answers. */
export function AgentTryPanel({ attributes, trying, onPick, brief }: { attributes: Record<string, any>; trying: Trying; /** A step's name was clicked. */ onPick?: (step: string) => void; /** The answers are shown somewhere else. */ brief?: boolean }) {
  const [text, setText] = useState('');
  const steps = stepsOf(attributes);
  const { result, busy, problem } = trying;
  const wants = tryNeeds(attributes);
  const missing = flowProblem(attributes);
  const cost = Object.values(result?.steps ?? {}).reduce((sum, s) => sum + (s.cost ?? 0), 0);
  const last = useRef<HTMLLIElement>(null);
  const shown = steps.filter((s) => result?.steps[s.id]);
  useEffect(() => { if (busy) last.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [shown.length, busy]);
  const why = missing ?? (wants && !text.trim() ? `Type ${wants.replace(/^An? /, (m) => m.toLowerCase()).replace(/^S/, 's')} first.` : null);
  return (
    <section aria-label="Try it" className="space-y-2">
      <div className="flex items-start gap-2">
        <textarea aria-label="What to try it with" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={wants ?? 'Leave this empty to use what goes in, or type something else to try'}
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        {busy
          ? <button type="button" onClick={() => void trying.stop()} className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Square className="h-3.5 w-3.5" /> Stop</button>
          : <button type="button" onClick={() => void trying.start(attributes, text)} disabled={!!why} title={why ?? undefined} className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-violet-600 px-3 py-1.5 text-sm text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Try it</button>}
      </div>
      <p role="status" className="text-xs text-gray-500">
        {busy ? (result?.state === 'running' ? 'Running it now.' : 'Getting ready…')
          : result?.state === 'done' ? `It worked${cost ? `, for $${cost.toFixed(cost < 0.01 ? 4 : 2)}` : ''}. Nothing was saved.`
            : result?.state === 'stopped' ? 'Stopped.' : 'It really asks the AI and uses its tools, but saves nothing in the project and posts no answer.'}
      </p>
      {problem && !busy && <p role="alert" className="break-words rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-800">{problem}</p>}
      {!brief && <AgentAnswers ids={shown.map((s) => s.id)} answers={result?.steps ?? {}} onPick={onPick} last={last} />}
    </section>
  );
}

/** What each step came to, one under the other. */
export function AgentAnswers({ ids, answers, onPick, last }: { ids: string[]; answers: AgentTry['steps']; onPick?: (step: string) => void; last?: Ref<HTMLLIElement> }) {
  if (!ids.length) return null;
  return (
    <ol aria-label="What each step answered" className="space-y-1.5">
      {ids.map((id, i) => {
        const r = answers[id];
        return (
          <li key={id} ref={i === ids.length - 1 ? last : undefined} className="rounded-md border border-gray-200 bg-white px-2.5 py-2">
            <div className="flex items-center gap-1.5 text-xs">
              <TryMark state={r.state} />
              {onPick ? <button type="button" onClick={() => onPick(id)} className="font-medium text-gray-900 hover:underline">{readable(id)}</button> : <span className="font-medium text-gray-900">{readable(id)}</span>}
              <span className="truncate text-gray-500">{outcomeOf(r)}</span>
            </div>
            {r.note && <p className="mt-1 text-xs text-amber-800">{r.note}</p>}
            {r.error && <p className="mt-1 break-words text-xs text-red-700">{r.error}</p>}
            {r.text && <Answer text={r.text} cut={r.cut} />}
          </li>
        );
      })}
    </ol>
  );
}

function Answer({ text, cut }: { text: string; cut?: boolean }) {
  const [all, setAll] = useState(false);
  const long = text.length > 280 || text.split('\n').length > 4;
  const said = readAnswer(text, cut);
  return (
    <div className="mt-1">
      {said.kind === 'text'
        ? <p className={`whitespace-pre-wrap break-words text-sm text-gray-800 ${long && !all ? 'line-clamp-4' : ''}`}>{text}{all && cut ? '…' : ''}</p>
        : <div className={long && !all ? 'max-h-24 overflow-hidden' : ''}><Laid answer={said} />{all && cut && <p className="mt-2 text-xs text-gray-500">This is only the start of it.</p>}</div>}
      {long && <button type="button" onClick={() => setAll(!all)} className="mt-0.5 text-xs text-primary hover:underline">{all ? 'Show less' : 'Show all'}</button>}
    </div>
  );
}
