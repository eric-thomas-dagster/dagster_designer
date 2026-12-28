import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Play, Plus, Square, Trash2, X } from 'lucide-react';
import { compareAll, keepExamples, keptExamples, MOST_EXAMPLES, type Outcome } from '@/lib/agentCompare';
import { changesFrom, changingTools, type EarlierTry } from '@/lib/agentTries';
import { stepsOf } from '@/lib/agentFlow';
import { ago } from '@/lib/catalog';
import { Answer } from './AgentTry';

const money = (n: number) => `$${n.toFixed(n < 0.01 ? 4 : 2)}`;

function Cell({ outcome }: { outcome?: Outcome }) {
  if (!outcome) return null;
  if (outcome.state === 'waiting') return <p className="text-xs text-gray-400">Waiting</p>;
  if (outcome.state === 'running') return <p role="status" className="flex items-center gap-1.5 text-xs text-gray-600"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Working</p>;
  if (outcome.state === 'stopped') return <p className="text-xs text-gray-500">Stopped</p>;
  return (
    <>
      {outcome.error ? <p className="break-words text-xs text-red-700">{outcome.error}</p> : outcome.text ? <Answer text={outcome.text} cut={outcome.cut} /> : <p className="text-xs text-gray-500">It said nothing.</p>}
      <p className="mt-1 text-xs text-gray-500">{[outcome.seconds != null ? `${outcome.seconds} s` : '', outcome.cost ? money(outcome.cost) : ''].filter(Boolean).join(' · ')}</p>
    </>
  );
}

/** The agent on several examples at once, as it is now and, if wanted, as it was in an earlier try. */
export function AgentCompare({ projectId, attributes, earlier, look, needs, onUse, onClose }: {
  projectId: string;
  attributes: Record<string, any>;
  earlier: EarlierTry[];
  /** Leave out what could change something. */
  look: boolean;
  /** What an example has to be. Null: it can also work on what it normally reads. */
  needs: string | null;
  onUse?: (steps: Record<string, any>[]) => void;
  onClose: () => void;
}) {
  const [examples, setExamples] = useState<string[]>(() => { const kept = keptExamples(projectId, attributes); return kept.length ? kept : ['', '']; });
  const older = earlier.map((t) => ({ t, changes: changesFrom(t.steps, stepsOf(attributes)) })).filter((o) => o.changes.length);
  const [against, setAgainst] = useState(older[0]?.t.at ?? '');
  const other = older.find((o) => o.t.at === against);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key !== 'Escape') return; e.stopPropagation(); if (!busy) onClose(); };
    window.addEventListener('keydown', onKey, true); // before the form behind it
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const versions = [attributes, ...(other ? [{ ...attributes, steps: other.t.steps }] : [])];
  const empty = examples.filter((e) => !e.trim()).length;
  const why = needs && empty ? 'Fill in every example, or remove the empty ones.' : !needs && empty > 1 ? 'Only one example can be empty.' : null;
  const changes = !look && versions.some((v) => changingTools(v).length > 0);
  const count = examples.length * versions.length;
  const spent = Object.values(outcomes).reduce((sum, o) => sum + (o.cost ?? 0), 0);

  const start = () => {
    keepExamples(projectId, attributes, examples);
    setOutcomes(Object.fromEntries(examples.flatMap((_, e) => versions.map((_v, v) => [`${e}:${v}`, { state: 'waiting' } as Outcome]))));
    setBusy(true);
    stop.current = compareAll({
      projectId, versions, examples, look,
      say: (e, v, o) => setOutcomes((all) => ({ ...all, [`${e}:${v}`]: o })),
      done: () => { stop.current = null; setBusy(false); },
    });
  };
  const end = () => {
    stop.current?.();
    stop.current = null;
    setBusy(false);
    setOutcomes((all) => Object.fromEntries(Object.entries(all).map(([k, o]) => [k, o.state === 'waiting' || o.state === 'running' ? { state: 'stopped' } : o])));
  };
  const change = (next: string[]) => { setExamples(next); setOutcomes({}); };

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label="Try several examples" className="flex max-h-[90vh] w-full max-w-6xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900">Try several examples</h2>
            <p className="text-sm text-gray-600">See how the instructions do on different things, and whether a change made them better.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          <table className="w-full table-fixed border-collapse text-left text-sm">
            <thead>
              <tr className="align-bottom">
                <th scope="col" className="w-1/4 pb-2 pr-4 font-medium text-gray-900">Example</th>
                <th scope="col" className="pb-2 pr-4 font-medium text-gray-900">As it is now</th>
                {older.length > 0 && (
                  <th scope="col" className="pb-2 font-medium text-gray-900">
                    <label className="flex items-center gap-2">
                      <span className="shrink-0">Compared with</span>
                      <select value={against} disabled={busy} onChange={(e) => { setAgainst(e.target.value); setOutcomes({}); }} className="min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1 text-sm font-normal">
                        <option value="">Nothing</option>
                        {older.map((o) => <option key={o.t.at} value={o.t.at}>{`The try from ${ago(new Date(o.t.at).getTime() / 1000)}: ${o.changes.join('; ')}`}</option>)}
                      </select>
                    </label>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {examples.map((text, e) => (
                <tr key={e} className="border-t border-gray-200 align-top">
                  <td className="py-3 pr-4">
                    <div className="flex items-start gap-1">
                      <textarea aria-label={`Example ${e + 1}`} rows={3} value={text} disabled={busy} onChange={(ev) => change(examples.map((x, i) => (i === e ? ev.target.value : x)))}
                        placeholder={needs ?? 'Leave this empty to use what goes in'} className="min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1.5 text-sm" />
                      {examples.length > 1 && <button type="button" disabled={busy} onClick={() => change(examples.filter((_, i) => i !== e))} aria-label={`Remove example ${e + 1}`} className="rounded p-1 text-gray-400 hover:bg-gray-100 disabled:opacity-50"><Trash2 className="h-3.5 w-3.5" /></button>}
                    </div>
                  </td>
                  {versions.map((_, v) => <td key={v} className="py-3 pr-4"><Cell outcome={outcomes[`${e}:${v}`]} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
          {examples.length < MOST_EXAMPLES && !busy && (
            <button type="button" onClick={() => change([...examples, ''])} className="mt-1 inline-flex items-center gap-1 text-sm text-primary hover:underline"><Plus className="h-3.5 w-3.5" /> Add an example</button>
          )}
          {!older.length && <p className="mt-3 text-xs text-gray-500">After you change the instructions, you can compare them with an earlier try here.</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <p role="status" className="mr-auto text-xs text-gray-600">
            {why ?? (busy ? 'They run one after the other.' : `${count === 1 ? 'This asks the AI once' : `This asks the AI ${count} times, one after the other`}. ${changes ? 'It can really change and send things: “Only look while trying” is off.' : 'Nothing is saved.'}`)}{spent > 0 && ` So far: ${money(spent)}.`}
          </p>
          {onUse && other && !busy && <button type="button" onClick={() => { onUse(other.t.steps); onClose(); }} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">Go back to the earlier version</button>}
          {busy
            ? <button type="button" onClick={end} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-4 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Square className="h-3.5 w-3.5" /> Stop</button>
            : <button type="button" onClick={start} disabled={!!why} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Try them</button>}
        </div>
      </div>
    </div>, document.body);
}
