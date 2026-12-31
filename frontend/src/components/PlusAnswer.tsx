import { useContext, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import { readable, stepsOf } from '@/lib/agentFlow';
import type { Way } from '@/lib/agentHistory';
import { followsInstructions } from '@/lib/changeAnswer';
import { friendlyError } from '@/lib/friendlyError';
import { openRun } from '@/lib/runLink';
import { asItIs, modelsLike, wayTo, type Other } from '@/lib/whatIf';
import { agentsApi, type AgentLastRun, type AgentRating, type DeployedAgent } from '@/services/api';
import { Field, INPUT_CLASS, Instructions } from './AgentFields';
import { NoRatings, RateAnswer } from './RateAnswer';
import { openSettings } from './SettingsDialog';

const said = (e: any): string => { const d = e?.response?.data?.detail; if (d) return String(d); const f = friendlyError(e?.message ?? String(e)); return [f.summary, f.hint].filter(Boolean).join(' '); };

/** Under an answer of an agent that is live on Dagster+: have it changed there, or see what other instructions would do. */
export function PlusAnswer({ projectId, agent, step, last, rating, onRuns, onWay }: {
  projectId: string; agent: DeployedAgent; step: string; last: AgentLastRun; rating?: AgentRating | null;
  /** A run started that changes this answer. */
  onRuns: (runId: string) => void;
  /** Shows the lines that change, to keep as a draft. */
  onWay: (way: Way) => void;
}) {
  const [words, setWords] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const op = agent.steps.find((s) => s.id === step)?.op;
  const answer = last.steps[step];
  const cantRate = !!useContext(NoRatings);
  const rate = <><RateAnswer projectId={projectId} runId={last.run_id} asset={agent.assets[0]} rating={rating} />{!cantRate && <p className="mt-1 text-xs text-gray-500">Kept in the deployment’s receipt store, where your team sees it too.</p>}</>;
  if (!followsInstructions(op) || answer?.state !== 'done') return <div className="mt-3">{rate}</div>;
  const can = agent.complete && !answer.cut;
  const send = async () => {
    setBusy(true); setProblem(null); setRun(null);
    try {
      const id = await agentsApi.changeDeployed(projectId, { code_location: agent.code_location, agent: agent.name, step, words: words.trim() });
      setRun(id); setWords(''); onRuns(id);
    } catch (e) { setProblem(said(e)); } finally { setBusy(false); setSure(false); }
  };
  return (
    <div className="mt-3">
      <div className="mb-3">{rate}</div>
      {can ? (
        <form aria-label="Change this answer" onSubmit={(e) => { e.preventDefault(); if (words.trim()) setSure(true); }}>
          <label className="text-sm font-medium text-gray-900" htmlFor={`plus-${step}`}>Something not right?</label>
          <textarea id={`plus-${step}`} rows={2} value={words} disabled={busy} onChange={(e) => { setWords(e.target.value); setSure(false); }} placeholder="Say what to change. For example: leave out the pricing part" className={`mt-1 ${INPUT_CLASS} disabled:bg-gray-50`} />
          {sure ? (
            <div role="group" aria-label="Are you sure?" className="mt-1.5 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <p>This runs on Dagster+ and replaces the live answer.{agent.steps.length > 1 && ' Other steps may run again too, so anything they send is sent again.'}</p>
              <div className="mt-2 flex gap-2">
                <button type="button" disabled={busy} onClick={() => void send()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50">{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{busy ? 'Starting it…' : 'Yes, change it'}</button>
                <button type="button" disabled={busy} onClick={() => setSure(false)} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Cancel</button>
              </div>
            </div>
          ) : <button type="submit" disabled={!words.trim()} className="mt-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50">Change it now</button>}
        </form>
      ) : <p className="text-xs text-gray-600">{answer.cut ? 'Dagster+ only keeps the start of an answer this long, so it can’t be changed from here. You can change its instructions.' : 'Upgrade its component library and publish it again to change answers from here.'}</p>}
      {run && <p role="status" className="mt-2 rounded bg-emerald-50 px-2.5 py-1.5 text-sm text-gray-800">Dagster+ is changing it. The new answer shows here when it’s done. <button type="button" onClick={() => openRun(run)} className="text-primary hover:underline">See the run</button></p>}
      {problem && <p role="alert" className="mt-2 text-sm text-red-700">It couldn’t be changed. {problem}</p>}
      <button type="button" onClick={() => setAsking(true)} className="mt-3 rounded-md border border-violet-300 bg-violet-50 px-3 py-1.5 text-sm text-violet-800 hover:bg-violet-100">What if it worked differently?</button>
      {asking && <PlusWhatIf projectId={projectId} agent={agent} step={step} onWay={onWay} onClose={() => setAsking(false)} />}
    </div>
  );
}

function PlusWhatIf({ projectId, agent, step: id, onWay, onClose }: { projectId: string; agent: DeployedAgent; step: string; onWay: (way: Way) => void; onClose: () => void }) {
  const { data, error, isFetching, refetch } = useQuery({ queryKey: ['deployed-agent-settings', projectId, agent.code_location, agent.name], queryFn: () => agentsApi.deployedSettings(projectId, agent.code_location, agent.name), retry: false, staleTime: 60_000 });
  const [typed, setTyped] = useState<Other | null>(null);
  const step = data && stepsOf(data).find((s) => s.id === id);
  const now = step && asItIs(step);
  const other = typed ?? now;
  const way = step && other ? wayTo(step, other) : null;
  const models = modelsLike(now?.model ?? '');
  const problem = error ? said(error) : data && !step ? 'Its repository has no step by this name any more.' : null;
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[680px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900">What if “{readable(id)}” worked differently?</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm text-gray-800">
            <p className="text-gray-600">Change it here. Dagster+ then runs it in a copy, and you see both answers side by side. The live agent stays as it is until you merge.</p>
            {isFetching && !data && <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Reading its instructions from GitHub…</p>}
            {problem && !isFetching && <p role="alert" className="text-red-700">{problem.replace(' (Settings, GitHub)', '')} {/sign in to github/i.test(problem) && <button type="button" onClick={() => openSettings('github')} className="text-primary underline">Sign in</button>} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
            {now && other && (
              <>
                {now.instructions ? <Instructions rows={8} value={other.instructions} onChange={(instructions) => setTyped({ ...other, instructions })} /> : <p className="text-gray-600">This step has no instructions of its own to change.</p>}
                {now.model && (
                  <Field label="Model">
                    {models.length > 0 ? <select value={other.model} onChange={(e) => setTyped({ ...other, model: e.target.value })} className={INPUT_CLASS}>{models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
                      : <input value={other.model} onChange={(e) => setTyped({ ...other, model: e.target.value })} className={`${INPUT_CLASS} font-mono`} />}
                  </Field>
                )}
              </>
            )}
          </div>
          <div className="flex justify-end border-t border-gray-200 px-5 py-3">
            <button type="button" disabled={!way} onClick={() => { onClose(); onWay(way!); }} className="rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50">Next: see what changes</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
