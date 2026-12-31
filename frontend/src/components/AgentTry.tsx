import { readAnswer } from '@/lib/agentAnswer';
import { Answer as Laid } from './AgentAnswerView';
import { useEffect, useRef, useState, type Ref } from 'react';
import { Check, Loader2, Minus, Play, Square, X } from 'lucide-react';
import { flowProblem, readable, stepsOf } from '@/lib/agentFlow';
import { isKept, keepTold, outcomeOf, tryNeeds, type Told, type Trying } from '@/lib/agentTry';
import { changesFrom, changingTools, costOf } from '@/lib/agentTries';
import { ago } from '@/lib/catalog';
import { cantChat, tried } from '@/lib/agentChat';
import { AgentChat } from './AgentChat';
import { AgentCompare } from './AgentCompare';
import { SimpleMarkdown } from './SimpleMarkdown';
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
export function AgentTryPanel({ attributes, trying, onPick, brief, onUse }: { /** Puts the steps of an earlier try back. */ onUse?: (steps: Record<string, any>[], more?: Record<string, any>) => void; attributes: Record<string, any>; trying: Trying; /** A step's name was clicked. */ onPick?: (step: string) => void; /** The answers are shown somewhere else. */ brief?: boolean }) {
  const [text, setText] = useState('');
  const steps = stepsOf(attributes);
  const { result, busy, problem } = trying;
  const wants = tryNeeds(attributes);
  const missing = flowProblem(attributes);
  const cost = costOf(result?.steps ?? {});
  const { recall } = trying;
  const agent = attributes.asset_name_prefix;
  useEffect(() => { recall({ asset_name_prefix: agent }); }, [agent]); // eslint-disable-line react-hooks/exhaustive-deps
  const changing = changingTools(attributes);
  // While it runs the newest one kept is the one before; when it's done, that is this one.
  const before = (busy ? trying.earlier[0] : trying.earlier[1])?.answers;
  const last = useRef<HTMLLIElement>(null);
  const shown = steps.filter((s) => result?.steps[s.id]);
  useEffect(() => { if (busy) last.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [shown.length, busy]);
  // When it's done, the answer is what to look at: it is often below the edge.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) last.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    wasBusy.current = busy;
  }, [busy]);
  // Starting it is the real thing: Claude has no way to only look.
  const starts = steps.some((s) => s.op === 'claude_cloud_task');
  const [sure, setSure] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [chatting, setChatting] = useState(false);
  const why = missing ?? (wants && !text.trim() ? `Type ${wants.replace(/^An? /, (m) => m.toLowerCase()).replace(/^S/, 's')} first.` : starts && !sure ? 'Tick the box below first.' : null);
  return (
    <section aria-label="Try it" data-not-kept className="space-y-2">
      <div className="flex items-start gap-2">
        <textarea aria-label="What to try it with" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={wants ?? 'Leave this empty to use what goes in, or type something else to try'}
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        {busy
          ? <button type="button" onClick={() => void trying.stop()} className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Square className="h-3.5 w-3.5" /> Stop</button>
          : <button type="button" onClick={() => void trying.start(attributes, text)} disabled={!!why} title={why ?? undefined} className="inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-violet-600 px-3 py-1.5 text-sm text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Try it</button>}
      </div>
      <p role="status" className="text-xs text-gray-500">
        {busy ? (result?.state === 'running' ? 'Running it now.' : 'Getting ready…')
          : missing && steps.length ? missing
          : result?.state === 'done' ? `It worked${cost ? `, for $${cost.toFixed(cost < 0.01 ? 4 : 2)}` : ''}. Nothing was saved.`
            : result?.state === 'stopped' ? 'Stopped.' : starts ? 'This starts the real task. Nothing is saved in the project.' : changing.length && trying.look ? 'It really asks the AI, but only looks: nothing is changed or saved.' : 'It really asks the AI and uses its tools, but saves nothing in the project and posts no answer.'}
      </p>
      {!busy && !starts && !missing && steps.length > 0 && trying.projectId && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-primary">
          {!cantChat(attributes) && <button type="button" onClick={() => setChatting(true)} className="hover:underline">Chat with it</button>}
          <button type="button" onClick={() => setComparing(true)} className="hover:underline">Compare with another AI or an earlier version, on several examples</button>
        </p>
      )}
      {chatting && trying.projectId && <AgentChat projectId={trying.projectId} agent={String(agent ?? '')} name={agent ? readable(String(agent)) : 'Your agent'} talk={tried(trying.projectId, attributes)}
        about="This is the agent as it is on screen now. It remembers this conversation. Nothing is saved or sent." onClose={() => setChatting(false)} />}
      {comparing && trying.projectId && <AgentCompare projectId={trying.projectId} attributes={attributes} earlier={trying.earlier} look={trying.look} needs={wants} typed={text} onUse={onUse} onClose={() => setComparing(false)} />}
      {problem && !busy && <p role="alert" className="break-words rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-800">{problem}</p>}
      {starts && (
        <label className="flex items-start gap-2 text-xs text-gray-700">
          <input type="checkbox" className="mt-0.5" checked={sure} disabled={busy} onChange={(e) => setSure(e.target.checked)} />
          <span>Really start the task in Claude. It does everything it normally does, such as sending and saving, and counts toward your Claude plan. Stopping the try doesn’t stop it.</span>
        </label>
      )}
      {changing.length > 0 && (
        <label className="flex items-start gap-2 text-xs text-gray-700">
          <input type="checkbox" className="mt-0.5" checked={trying.look} disabled={busy} onChange={(e) => trying.setLook(e.target.checked)} />
          <span>Only look while trying{trying.look ? '. It tells you what it would have changed or written.' : ': off, so trying it can change files and write in the services it may use.'}</span>
        </label>
      )}
      {!brief && <AgentAnswers before={before} onAgain={!busy && result && result.state !== 'stopped' && steps.length > 1 ? (id) => void trying.start(attributes, text, id) : undefined}
        onReply={!busy && result ? (id, words) => void trying.start(attributes, text, id, words) : undefined} told={trying.told} kept={(t) => isKept(steps, t)} onKeep={onUse ? (t) => onUse(keepTold(steps, t)) : undefined}
        ids={shown.map((s) => s.id)} answers={result?.steps ?? {}} onPick={onPick} last={last} />}
      {!busy && onUse && trying.earlier.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-gray-600">Earlier tries ({trying.earlier.length})</summary>
          <ul className="mt-1.5 divide-y divide-gray-200 rounded-md border border-gray-200 bg-white">
            {trying.earlier.map((t) => {
              const changes = changesFrom(t.steps, steps);
              const spent = costOf(t.answers);
              return (
                <li key={t.at} className="flex items-start gap-3 px-2.5 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-gray-900">{ago(new Date(t.at).getTime() / 1000)}{t.ok ? '' : ', didn’t work'}{spent ? `, $${spent.toFixed(spent < 0.01 ? 4 : 2)}` : ''}</p>
                    <p className="text-gray-500">{changes.length ? `Different from now: ${changes.join('; ')}` : 'The same as now'}</p>
                  </div>
                  {changes.length > 0 && <button type="button" onClick={() => onUse(t.steps)} className="shrink-0 text-primary hover:underline">Use this version</button>}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}

/** What each step came to, one under the other. */
export function AgentAnswers({ ids, answers, onPick, last, before, onAgain, onReply, told = [], kept, onKeep }: { /** Tell a step what to change. */ onReply?: (step: string, words: string) => void; told?: Told[]; kept?: (t: Told) => boolean; onKeep?: (t: Told) => void; /** What they answered the time before. */ before?: AgentTry['steps']; /** Try this step alone again. */ onAgain?: (step: string) => void; ids: string[]; answers: AgentTry['steps']; onPick?: (step: string) => void; last?: Ref<HTMLLIElement> }) {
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
              <span className="min-w-0 flex-1 truncate text-gray-500">{outcomeOf(r)}</span>
              {onAgain && r.state !== 'skipped' && <button type="button" onClick={() => onAgain(id)} title="Runs this step alone, with what the others answered" className="shrink-0 text-primary hover:underline">Try this step again</button>}
            </div>
            {r.note && <p className="mt-1 text-xs text-amber-800">{r.note}</p>}
            {r.error && <p className="mt-1 break-words text-xs text-red-700">{r.error}</p>}
            {r.text && <Answer key={r.state} text={r.text} cut={r.cut} open={i === ids.length - 1 && r.state === 'done' && r.text.length < 3000} />}
            {told.filter((t) => t.step === id).map((t, n) => (
              <p key={n} className="mt-1.5 flex items-start gap-2 rounded bg-gray-50 px-2 py-1 text-xs text-gray-700">
                <span className="min-w-0 flex-1 break-words">You asked: {t.words}</span>
                {onKeep && (kept?.(t) ? <span className="shrink-0 text-gray-500">In its instructions</span> : <button type="button" onClick={() => onKeep(t)} className="shrink-0 text-primary hover:underline">Add to its instructions</button>)}
              </p>
            ))}
            {onReply && r.can_reply && <Reply onSend={(words) => onReply(id, words)} />}
            {before?.[id]?.text && r.text && before[id].text !== r.text && r.state === 'done' && (
              <details className="mt-1 text-xs">
                <summary className="cursor-pointer text-primary">Compare with the time before</summary>
                <div className="mt-1 rounded border border-gray-200 bg-gray-50 px-2 py-1.5"><p className="text-gray-500">Before: {outcomeOf(before[id])}</p><Answer text={before[id].text!} cut={before[id].cut} /></div>
              </details>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Something to change in an answer, without all the work before it again. */
function Reply({ onSend }: { onSend: (words: string) => void }) {
  const [words, setWords] = useState('');
  return (
    <form className="mt-1.5" onSubmit={(e) => { e.preventDefault(); if (words.trim()) onSend(words.trim()); }}>
      <div className="flex items-end gap-2">
        <textarea aria-label="What it should change" rows={2} value={words} onChange={(e) => setWords(e.target.value)} placeholder="What should it change? For example: make it half as long"
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        <button type="submit" disabled={!words.trim()} className="shrink-0 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50">Ask for this</button>
      </div>
      <p className="mt-0.5 text-xs text-gray-500">It carries on from what it already found, so this is much quicker than starting over.</p>
    </form>
  );
}

export function Answer({ text, cut, open }: { text: string; cut?: boolean; /** Not shortened: it is what somebody asked for. */ open?: boolean }) {
  const [all, setAll] = useState(!!open);
  const long = text.length > 280 || text.split('\n').length > 4;
  const said = readAnswer(text, cut);
  return (
    <div className="mt-1">
      {said.kind === 'text'
        // A line that ends is a line that ends, also where Markdown would run it on.
        ? <div className={`break-words ${long && !all ? 'relative max-h-24 overflow-hidden' : ''}`}><SimpleMarkdown large text={text.replace(/([^\n])\n(?!\n)/g, '$1  \n') + (all && cut ? '…' : '')} /></div>
        : <div className={long && !all ? 'max-h-24 overflow-hidden' : ''}><Laid answer={said} />{all && cut && <p className="mt-2 text-xs text-gray-500">This is only the start of it.</p>}</div>}
      {long && <button type="button" onClick={() => setAll(!all)} className="mt-0.5 text-xs text-primary hover:underline">{all ? 'Show less' : 'Show all'}</button>}
    </div>
  );
}
