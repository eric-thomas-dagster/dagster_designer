import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Loader2, Play, Plus, Square, ThumbsUp, Trash2, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { nameOfOther, onlyReading, OTHER_MODEL, othersFor, serversOf, withOther } from '@/lib/otherAi';
import { agentToolsApi } from '@/services/api';
import { firstModel, modelIsReady, ModelFields, type ModelChoice } from './KnowledgeFields';
import { compareAll, keepExamples, keptExamples, MOST_EXAMPLES, type Outcome } from '@/lib/agentCompare';
import { changesFrom, changingTools, onlyLooking, type EarlierTry } from '@/lib/agentTries';
import { flowProblem, readable, stepsOf } from '@/lib/agentFlow';
import { ago } from '@/lib/catalog';
import { Answer } from './AgentTry';

const money = (n: number) => `$${n.toFixed(n < 0.01 ? 4 : 2)}`;

const spentOn = (o: { cost?: number; plan?: boolean; price?: number }) => (o.plan ? `on your plan${o.price ? `, ${money(o.price)} with a key` : ''}` : o.cost ? money(o.cost) : '');
const thousands = (n: number) => (n < 1000 ? `${n}` : n < 999_500 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`);

/** How one did on all examples together, or null while there is nothing to add up. */
export function totalOf(outcomes: (Outcome | undefined)[]): string | null {
  const ran = outcomes.filter((o): o is Outcome => o?.state === 'done');
  if (!ran.length) return null;
  const sum = (of: (o: Outcome) => number | undefined) => ran.reduce((n, o) => n + (of(o) ?? 0), 0);
  const plan = ran.some((o) => o.plan);
  return [`${Math.round(sum((o) => o.seconds) * 10) / 10} s`, spentOn({ cost: sum((o) => o.cost), plan, price: ran.every((o) => o.price) ? sum((o) => o.price) : undefined }),
    sum((o) => o.tokens) ? `${thousands(sum((o) => o.tokens))} tokens` : ''].filter(Boolean).join(' · ');
}

function Cell({ outcome }: { outcome?: Outcome }) {
  if (!outcome) return null;
  if (outcome.state === 'waiting') return <p className="text-xs text-gray-400">Waiting</p>;
  if (outcome.state === 'running') return <p role="status" className="flex items-center gap-1.5 text-xs text-gray-600"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Working</p>;
  if (outcome.state === 'stopped') return <p className="text-xs text-gray-500">Stopped</p>;
  return (
    <>
      {outcome.error ? <p className="break-words text-xs text-red-700">{outcome.error}</p> : outcome.text ? <Answer text={outcome.text} cut={outcome.cut} /> : <p className="text-xs text-gray-500">It said nothing.</p>}
      <p className="mt-1 text-xs text-gray-500">{[outcome.seconds != null ? `${outcome.seconds} s` : '', spentOn(outcome), outcome.tokens ? `${thousands(outcome.tokens)} tokens` : ''].filter(Boolean).join(' · ')}</p>
      {!!outcome.tools?.length && <p className="text-xs text-gray-500">Used {[...new Set(outcome.tools)].map(readable).join(', ')}</p>}
      {!!outcome.files?.length && <p className="break-words text-xs text-gray-500">Would have saved {outcome.files.join(', ')}</p>}
    </>
  );
}

/** The agent on several examples at once, as it is now and next to it with another AI, or as it was in an earlier try. */
export function AgentCompare({ projectId, attributes, earlier, look, needs, typed = '', onUse, onClose }: {
  projectId: string;
  attributes: Record<string, any>;
  earlier: EarlierTry[];
  /** Leave out what could change something. */
  look: boolean;
  /** What an example has to be. Null: it can also work on what it normally reads. */
  needs: string | null;
  /** What it was just tried with: the first example, unless there are examples from last time. */
  typed?: string;
  onUse?: (steps: Record<string, any>[], more?: Record<string, any>) => void;
  onClose: () => void;
}) {
  const [examples, setExamples] = useState<string[]>(() => { const kept = keptExamples(projectId, attributes); return kept.length ? kept : [typed, '']; });
  // The same version tried twice is offered once.
  const older = earlier.filter((t, i) => earlier.findIndex((o) => JSON.stringify(o.steps) === JSON.stringify(t.steps)) === i).map((t) => ({ t, changes: changesFrom(t.steps, stepsOf(attributes)) })).filter((o) => o.changes.length);
  const others = othersFor(attributes);
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  /** `then:` an earlier try, `ai:` somebody else, or nothing. */
  const [against, setAgainst] = useState(older[0] ? `then:${older[0].t.at}` : '');
  const [model, setModel] = useState<ModelChoice>(() => firstModel(components));
  const before = older.find((o) => against === `then:${o.t.at}`);
  const ai = against.startsWith('ai:') ? against.slice(3) : null;
  const [safe, setSafe] = useState(look);
  const [liked, setLiked] = useState<Record<number, number>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key !== 'Escape') return; e.stopPropagation(); if (!busy) onClose(); };
    window.addEventListener('keydown', onKey, true); // before the form behind it
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const whole = [attributes, ...(before ? [{ ...attributes, steps: before.t.steps }] : [])];
  // This project's tools can change things too, and here they would do it once for every answer.
  const wanted = [...new Set(whole.flatMap(serversOf))];
  const { data: registered, isError: unlisted } = useQuery({ queryKey: ['agent-tools', projectId], queryFn: () => agentToolsApi.list(projectId), enabled: wanted.length > 0, staleTime: 30_000, retry: 1 });
  const used = (registered?.servers ?? []).filter((s) => wanted.includes(s.name));
  const asked = useQueries({ queries: used.map((s) => ({ queryKey: ['server-tools', projectId, s.step], queryFn: () => agentToolsApi.tools(projectId, s.step), staleTime: 5 * 60_000, retry: false })) });
  const asking = wanted.length > 0 && !unlisted && (!registered || asked.some((q) => q.isLoading));
  const offered = Object.fromEntries(used.flatMap((s, i) => (asked[i].data?.tools ? [[s.name, asked[i].data!.tools!]] : [])));
  const unknown = asking ? [] : wanted.filter((n) => !offered[n]);
  const read = whole.map((v) => onlyReading(v, components, offered));
  const without = [...new Set(read.flatMap((v) => v.without))];
  const tried = whole.map((v, i) => (safe ? onlyLooking(read[i].attributes) : v));
  const changed = ai ? withOther(attributes, ai, model) : null;
  const versions = ai ? [tried[0], withOther(tried[0], ai, model).attributes] : tried;
  const names = ['As it is now', ...(ai ? [nameOfOther(ai, model)] : before ? ['The earlier version'] : [])];
  const empty = examples.filter((e) => !e.trim()).length;
  const why = ai === OTHER_MODEL && !modelIsReady(model) ? 'Choose the model, and the key or connection it uses.' : (versions[1] && flowProblem(versions[1])) || (asking && safe) ? (versions[1] && flowProblem(versions[1])) || 'Looking at what its tools can do…' : needs && empty ? 'Fill in every example, or remove the empty ones.' : !needs && empty > 1 ? 'Only one example can be empty.' : null;
  const risky = without.length > 0 || whole.some((v) => changingTools(v).length > 0);
  const changes = risky && !safe;
  const count = examples.length * versions.length;
  const spent = Object.values(outcomes).reduce((sum, o) => sum + (o.cost ?? 0), 0);

  const start = () => {
    keepExamples(projectId, attributes, examples);
    setLiked({});
    setOutcomes(Object.fromEntries(examples.flatMap((_, e) => versions.map((_v, v) => [`${e}:${v}`, { state: 'waiting' } as Outcome]))));
    setBusy(true);
    stop.current = compareAll({
      projectId, versions, examples, look: safe,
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
  const clear = () => { setOutcomes({}); setLiked({}); };
  const change = (next: string[]) => { setExamples(next); clear(); };
  const use = () => { if (ai && changed) { const { steps, ...more } = changed.attributes; onUse?.(steps, more); } else if (before) onUse?.(before.t.steps); onClose(); };

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label="Compare" className="flex max-h-[90vh] w-full max-w-6xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900">Compare</h2>
            <p className="text-sm text-gray-600">The same work, twice: with another AI, or as it was before you changed it.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          {ai === OTHER_MODEL && <fieldset disabled={busy} className="mb-4 max-w-xl"><legend className="sr-only">The other model</legend><ModelFields value={model} onChange={(m) => { setModel(m); clear(); }} /></fieldset>}
          {!!changed?.left.length && (
            <div role="status" className="mb-4 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
              {names[1]} gets the same instructions and this project’s tools, but not:
              <ul className="ml-4 list-disc">{changed.left.map((l) => <li key={l}>{l}</li>)}</ul>
            </div>
          )}
          <table className="w-full table-fixed border-collapse text-left text-sm">
            <thead>
              <tr className="align-bottom">
                <th scope="col" className="w-1/4 pb-2 pr-4 font-medium text-gray-900">Example</th>
                <th scope="col" className="pb-2 pr-4 font-medium text-gray-900">As it is now</th>
                <th scope="col" className="pb-2 font-medium text-gray-900">
                  <label className="flex items-center gap-2">
                    <span className="shrink-0">Compared with</span>
                    <select value={against} disabled={busy} onChange={(e) => { setAgainst(e.target.value); clear(); }} className="min-w-0 flex-1 rounded-md border border-gray-300 px-2 py-1 text-sm font-normal">
                      <option value="">Nothing</option>
                      {others.length > 0 && <optgroup label="Another AI">{others.map((o) => <option key={o.id} value={`ai:${o.id}`}>{o.label}</option>)}</optgroup>}
                      {older.length > 0 && <optgroup label="An earlier version">{older.map((o) => <option key={o.t.at} value={`then:${o.t.at}`}>{`The try from ${ago(new Date(o.t.at).getTime() / 1000)}: ${o.changes.join('; ')}`}</option>)}</optgroup>}
                    </select>
                  </label>
                </th>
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
                  {versions.map((_, v) => (
                    <td key={v} className="py-3 pr-4">
                      <Cell outcome={outcomes[`${e}:${v}`]} />
                      {versions.length > 1 && versions.every((_v, i) => outcomes[`${e}:${i}`]?.state === 'done') && (
                        <button type="button" aria-pressed={liked[e] === v} onClick={() => setLiked(({ [e]: now, ...rest }) => (now === v ? rest : { ...rest, [e]: v }))}
                          className={`mt-1.5 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs ${liked[e] === v ? 'border-emerald-600 bg-emerald-50 text-emerald-800' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
                          <ThumbsUp className="h-3 w-3" /> {liked[e] === v ? 'You like this one better' : 'This one is better'}
                        </button>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {examples.length + versions.length > 2 && Object.values(outcomes).some((o) => o.state === 'done') && (
              <tfoot>
                <tr className="border-t border-gray-300 align-top">
                  <th scope="row" className="py-3 pr-4 font-medium text-gray-900">Together</th>
                  {versions.map((_, v) => {
                    const better = Object.values(liked).filter((x) => x === v).length;
                    return <td key={v} className="py-3 pr-4 text-gray-900">{totalOf(examples.map((_e, e) => outcomes[`${e}:${v}`])) ?? 'No answer yet'}{better > 0 && <span className="block text-xs text-emerald-800">Better on {better} of {examples.length}</span>}</td>;
                  })}
                </tr>
              </tfoot>
            )}
          </table>
          {examples.length < MOST_EXAMPLES && !busy && (
            <button type="button" onClick={() => change([...examples, ''])} className="mt-1 inline-flex items-center gap-1 text-sm text-primary hover:underline"><Plus className="h-3.5 w-3.5" /> Add an example</button>
          )}
          {risky && (
            <label className="mt-3 flex items-start gap-2 text-xs text-gray-700">
              <input type="checkbox" className="mt-0.5" checked={safe} disabled={busy} onChange={(e) => { setSafe(e.target.checked); clear(); }} />
              <span>Only look while comparing{without.length > 0 && <>. Left out: {without.map(readable).join(', ')}</>}. Each says what it would have changed.</span>
            </label>
          )}
          {safe && unknown.length > 0 && <p className="mt-2 text-xs text-amber-800">What {unknown.join(' and ')} can do couldn’t be read, so it may change something.</p>}
          {!older.length && <p className="mt-3 text-xs text-gray-500">After you change the instructions, you can compare them with an earlier try here.</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <p role="status" className="mr-auto text-xs text-gray-600">
            {why ?? (busy ? 'They run one after the other.' : `${count === 1 ? 'This asks the AI once' : `This asks the AI ${count} times, one after the other`}. ${changes ? 'It can really change and send things: “Only look while comparing” is off.' : 'Nothing is saved.'}`)}{spent > 0 && ` So far: ${money(spent)}.`}
          </p>
          {onUse && (ai || before) && !busy && !(ai && flowProblem(changed!.attributes)) && <button type="button" onClick={use} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">{ai ? `Use ${names[1]}` : 'Go back to the earlier version'}</button>}
          {busy
            ? <button type="button" onClick={end} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-4 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Square className="h-3.5 w-3.5" /> Stop</button>
            : <button type="button" onClick={start} disabled={!!why} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Try them</button>}
        </div>
      </div>
    </div>, document.body);
}
