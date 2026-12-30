import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Loader2, Play, Square, X } from 'lucide-react';
import { useOnlyLooking } from '@/hooks/useOnlyLooking';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { isTrying, outcomeOf } from '@/lib/agentTry';
import { friendlyError } from '@/lib/friendlyError';
import { alwaysRun, asItIs, givenIn, modelsLike, withOtherWay, whyNot, type Other } from '@/lib/whatIf';
import { agentsApi, type AgentLastRun, type AgentTry } from '@/services/api';
import { AnswerText } from './AgentAnswerView';
import { INPUT_CLASS, Instructions, Field } from './AgentFields';

type Settings = Record<string, any>;

/** One step of a past run, done again another way: what it said, and what it would have said, side by side. */
export function WhatIf({ projectId, attributes, step: id, last, onKeep, onClose }: {
  projectId: string; attributes: Settings; step: string; last: AgentLastRun;
  /** Opens the agent with this change, to look at and save. */
  onKeep: (attributes: Settings) => void;
  onClose: () => void;
}) {
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  const step = stepsOf(attributes).find((s) => s.id === id)!;
  const [other, setOther] = useState<Other>(() => asItIs(step));
  const [job, setJob] = useState<string | null>(null);
  const [tried, setTried] = useState<{ with: Other; result: AgentTry['steps'][string] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = withOtherWay(attributes, id, other);
  const alone = alwaysRun(changed, id);
  const { looking, without, asking } = useOnlyLooking(projectId, [alone], components);
  const over = useRef(false), going = useRef<string | null>(null);
  useEffect(() => { over.current = false; return () => { over.current = true; if (going.current) void agentsApi.tryStop(going.current).catch(() => undefined); }; }, []);
  const same = JSON.stringify(other) === JSON.stringify(asItIs(step));
  const models = modelsLike(asItIs(step).model);
  const was = last.steps[id];

  const send = async () => {
    setProblem(null); setTried(null); setJob('starting');
    try {
      const run = await agentsApi.tryStart(projectId, looking[0], last.input ?? '', { only: id, given: givenIn(last) });
      going.current = run;
      setJob(run);
      let t = await agentsApi.tryStatus(run);
      while (!over.current && going.current === run && isTrying(t)) { await new Promise((r) => setTimeout(r, 700)); if (!over.current && going.current === run) t = await agentsApi.tryStatus(run); }
      if (over.current || going.current !== run) return;
      const result = t.steps[id];
      if (result?.state === 'done') setTried({ with: other, result });
      else setProblem(result?.error ?? t.error ?? 'It gave no answer.');
    } catch (e: any) {
      const f = friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
    }
    going.current = null;
    setJob(null);
  };
  const stop = () => { const run = going.current; going.current = null; setJob(null); if (run) void agentsApi.tryStop(run).catch(() => undefined); };
  const stale = tried && JSON.stringify(tried.with) !== JSON.stringify(other);

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[60] flex max-h-[90vh] w-[min(72rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-3">
            <div>
              <Dialog.Title className="text-base font-semibold text-gray-900">What if “{readable(id)}” worked differently?</Dialog.Title>
              <p className="text-sm text-gray-600">Change its instructions or its model, and see what it would have said to the same work. Nothing is saved.</p>
            </div>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <fieldset disabled={!!job} className="grid gap-4 md:grid-cols-[1fr_16rem]">
              <Instructions rows={5} value={other.instructions} onChange={(instructions) => setOther({ ...other, instructions })} />
              {(other.model || asItIs(step).model) && (
                <Field label="Model">
                  {models.length > 0
                    ? <select value={other.model} onChange={(e) => setOther({ ...other, model: e.target.value })} className={INPUT_CLASS}>{models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
                    : <input value={other.model} onChange={(e) => setOther({ ...other, model: e.target.value })} className={`${INPUT_CLASS} font-mono`} />}
                </Field>
              )}
            </fieldset>
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <Side title="What it said" about={outcomeOf(was)}><AnswerText text={was.text ?? ''} cut={was.cut} /></Side>
              <Side title="What it would have said" about={tried ? outcomeOf(tried.result) : ''} mark={!!tried}>
                {job ? <p role="status" className="flex items-center gap-2 p-4 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" /> Working on it…</p>
                  : problem ? <p role="alert" className="break-words p-4 text-sm text-red-700">{problem}</p>
                    : tried ? <>{stale && <p className="px-4 pt-3 text-xs text-amber-800">You changed something after this answer.</p>}<AnswerText text={tried.result.text ?? ''} cut={tried.result.cut} /></>
                      : <p className="p-4 text-sm text-gray-500">{same ? 'Change something above, then try it.' : 'Ready to try.'}</p>}
              </Side>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
            <p className="mr-auto text-xs text-gray-600">Only this step runs, with what it read in that run.{without.length > 0 && ` Left out, because it could change something: ${without.map(readable).join(', ')}.`}</p>
            {tried && !stale && !job && !same && <button type="button" onClick={() => { onClose(); onKeep(changed); }} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Keep this change</button>}
            {job ? <button type="button" onClick={stop} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-4 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Square className="h-3.5 w-3.5" /> Stop</button>
              : <button type="button" onClick={() => void send()} disabled={same || asking} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Try it</button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const Side = ({ title, about, mark, children }: { title: string; about: string; mark?: boolean; children: React.ReactNode }) => (
  <section aria-label={title} className={`min-w-0 rounded-md border ${mark ? 'border-violet-300' : 'border-gray-200'}`}>
    <h3 className="flex flex-wrap items-baseline gap-2 border-b border-gray-100 px-4 py-2 text-sm font-medium text-gray-900">{title}<span className="text-xs font-normal text-gray-500">{about}</span></h3>
    <div className="max-h-[42vh] overflow-y-auto">{children}</div>
  </section>
);

/** The way in, under an answer. Says nothing when this step can't be done again by itself. */
export function WhatIfButton(props: Omit<Parameters<typeof WhatIf>[0], 'onClose'>) {
  const [open, setOpen] = useState(false);
  if (whyNot(props.attributes, props.step, props.last)) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="mt-3 rounded-md border border-violet-300 bg-violet-50 px-3 py-1.5 text-sm text-violet-800 hover:bg-violet-100">What if it worked differently?</button>
      {open && <WhatIf {...props} onClose={() => setOpen(false)} />}
    </>
  );
}
