import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CircleHelp, ClipboardCheck, Loader2, Pencil, Play, Plus, Sparkles, Square, Trash2, X } from 'lucide-react';
import { useOnlyLooking } from '@/hooks/useOnlyLooking';
import { useProjectStore } from '@/hooks/useProject';
import { howLong, money } from '@/lib/agentHistory';
import { readable } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type AgentReceipt, type AgentTest, type AgentTestResult, type AgentTests as Tests } from '@/services/api';
import { useLastRun } from './AgentLook';
import { AiProblem } from './NeedsAi';

type NewTest = { id?: string; text: string; expect: string[] };
const said = (e: unknown) => friendlyError((e as any)?.response?.data?.detail ?? (e as Error)?.message ?? String(e)).summary;
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const same = (a: { text: string }, b: { text: string }) => a.text.trim() === b.text.trim();

/** A test made from what a run was given. What the person said was wrong is what it has to do better. */
export function testFrom(receipt: AgentReceipt): NewTest {
  const wrong = receipt.rating?.good === false ? receipt.rating.note.trim() : '';
  return { text: receipt.input ?? '', expect: wrong ? [`Doesn’t have this problem: ${wrong}`] : [] };
}

/** How they went together, in a few words. */
export function sumUp({ tests, results }: Pick<Tests, 'tests' | 'results'>): string {
  const ran = tests.map((t) => results[t.id]).filter(Boolean);
  if (!ran.length) return 'Not run yet';
  const good = ran.filter((r) => r.ok).length;
  const left = tests.length - ran.length;
  return `${good === tests.length ? (good === 1 ? 'Passed' : `All ${good} passed`) : `${good} of ${ran.length} passed`}${left ? `, ${left} not run yet` : ''}`;
}

/** An agent's tests: what it is given and what a good answer does, run together after a change. */
export function AgentTests({ projectId, component, attributes, making, onMade }: {
  projectId: string;
  component: string;
  attributes: Record<string, any>;
  /** A test to start with, made somewhere else on the page. */
  making?: NewTest | null;
  onMade?: () => void;
}) {
  const refresh = useQueryClient();
  const last = useLastRun(projectId, attributes);
  const key = ['agent-tests', projectId, component];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => agentsApi.tests(projectId, component), refetchInterval: (q) => (q.state.data?.running ? 1_000 : false), retry: 1 });
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  const { asking, unknown, without, looking, risky } = useOnlyLooking(projectId, [attributes], components);
  const [safe, setSafe] = useState(true);
  const [form, setForm] = useState<NewTest | null>(null);
  const box = useRef<HTMLElement>(null);
  useEffect(() => { if (making) { setForm(making); box.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }); onMade?.(); } }, [making]); // eslint-disable-line react-hooks/exhaustive-deps

  const keep = (now: Tests) => refresh.setQueryData(key, now);
  const tests = data?.tests ?? [];
  const save = useMutation({ mutationFn: (all: NewTest[]) => agentsApi.saveTests(projectId, component, all), onSuccess: keep });
  const run = useMutation({ mutationFn: (only?: string[]) => agentsApi.runTests(projectId, component, safe ? looking[0] : attributes, only), onSuccess: keep });
  const stop = useMutation({ mutationFn: () => agentsApi.stopTests(projectId, component), onSuccess: () => refresh.invalidateQueries({ queryKey: key }) });
  const think = useMutation({ mutationFn: () => agentsApi.suggestTests(projectId, component, last?.input ? [last.input] : []) });
  const ideas = (think.data ?? []).filter((i) => !tests.some((t) => same(t, i)));
  const busy = !!data?.running;
  const waiting = busy || run.isPending || (asking && safe);
  const problem = error ?? save.error ?? run.error ?? stop.error;

  if (!data && !error) return null;
  return (
    <section ref={box} aria-label="Tests" className="flex scroll-mt-4 gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <ClipboardCheck className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
      <div className="min-w-0 flex-1 space-y-3 text-sm text-gray-800">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="font-semibold text-gray-900">Tests</h3>
            {tests.length
              ? <p role="status" className="text-gray-600">{busy ? `Running, ${data!.running!.waiting.length} to go` : sumUp(data!)}{!busy && data!.changed && <b className="font-medium text-amber-800">. The agent was changed since, so run them again</b>}</p>
              : <p className="text-gray-600">Give it examples and say what a good answer does. After every change, one click shows whether it still does its job.</p>}
          </div>
          {tests.length > 0 && (busy
            ? <button type="button" onClick={() => stop.mutate()} disabled={stop.isPending} className={BUTTON}><Square className="h-3.5 w-3.5" /> Stop</button>
            : <button type="button" onClick={() => run.mutate(undefined)} disabled={waiting} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50"><Play className="h-3.5 w-3.5" /> {tests.length === 1 ? 'Run it' : `Run all ${tests.length}`}</button>)}
        </div>
        {problem && <p role="alert" className="text-red-700">{said(problem)}</p>}
        {data?.problem && !busy && <p role="alert" className="text-amber-800">{data.problem}</p>}

        {tests.length > 0 && (
          <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
            {tests.map((t) => (form?.id === t.id
              ? <li key={t.id} className="p-3"><Form start={form!} busy={save.isPending} onCancel={() => setForm(null)} onSave={(n) => save.mutate(tests.map((x) => (x.id === t.id ? { ...n, id: t.id } : x)), { onSuccess: () => setForm(null) })} /></li>
              : <One key={t.id} test={t} result={data!.results[t.id]} now={data!.running?.now === t.id} next={!!data!.running?.waiting.includes(t.id)} off={waiting || save.isPending}
                  onRun={() => run.mutate([t.id])} onEdit={() => setForm(t)} onDelete={() => save.mutate(tests.filter((x) => x.id !== t.id))} />))}
          </ul>
        )}

        {form && !form.id && <div className="rounded-md border border-violet-200 bg-violet-50/40 p-3"><Form start={form} busy={save.isPending} onCancel={() => setForm(null)} onSave={(n) => save.mutate([...tests, n], { onSuccess: () => setForm(null) })} /></div>}

        {ideas.length > 0 && (
          <div className="space-y-2">
            <p className="font-medium text-gray-900">Ideas. Add the ones that fit.</p>
            <ul className="space-y-2">
              {ideas.map((i) => (
                <li key={i.text} className="flex items-start gap-3 rounded-md border border-dashed border-gray-300 p-3">
                  <div className="min-w-0 flex-1"><p className="line-clamp-3 whitespace-pre-wrap break-words text-gray-900">{i.text}</p><ul className="mt-1 list-disc pl-4 text-xs text-gray-600">{i.expect.map((e) => <li key={e}>{e}</li>)}</ul></div>
                  <button type="button" disabled={save.isPending} onClick={() => save.mutate([...tests, i])} className={BUTTON}><Plus className="h-3.5 w-3.5" /> Add</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {think.error && <AiProblem error={think.error} again={() => think.mutate()} />}

        {!busy && (
          <div className="flex flex-wrap items-center gap-2">
            {!(form && !form.id) && <button type="button" onClick={() => setForm({ text: '', expect: [] })} className={BUTTON}><Plus className="h-3.5 w-3.5" /> Add a test</button>}
            <button type="button" onClick={() => think.mutate()} disabled={think.isPending} className={BUTTON}>{think.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-violet-600" />} {think.isPending ? 'Thinking of some…' : 'Suggest some'}</button>
          </div>
        )}
        {tests.length > 0 && (
          <div className="space-y-1 text-xs text-gray-500">
            {risky && (
              <label className="flex items-start gap-2 text-gray-700">
                <input type="checkbox" className="mt-0.5" checked={safe} disabled={busy} onChange={(e) => setSafe(e.target.checked)} />
                <span>Only look while testing{without.length > 0 && <>. Left out: {without.map(readable).join(', ')}</>}. It says what it would have changed.</span>
              </label>
            )}
            {safe && unknown.length > 0 && <p className="text-amber-800">What {unknown.join(' and ')} can do couldn’t be read, so a test may change something.</p>}
            {risky && !safe && <p className="text-amber-800">Every test can now really change and send things.</p>}
            <p>Each test asks the AI once, and once more to check the answer. Nothing is saved in the project.</p>
          </div>
        )}
      </div>
    </section>
  );
}

const ICON = { good: <Check className="h-4 w-4 text-emerald-600" aria-hidden />, bad: <X className="h-4 w-4 text-red-600" aria-hidden />, unknown: <CircleHelp className="h-4 w-4 text-amber-600" aria-hidden /> };
const icon = (ok: boolean | null) => (ok === null ? ICON.unknown : ok ? ICON.good : ICON.bad);

function One({ test, result: r, now, next, off, onRun, onEdit, onDelete }: { test: AgentTest; result?: AgentTestResult; now: boolean; next: boolean; off: boolean; onRun: () => void; onEdit: () => void; onDelete: () => void }) {
  const state = now ? 'Running' : next ? 'Waiting' : !r ? 'Not run yet' : r.ok ? 'Passed' : r.ok === null ? 'Couldn’t be checked' : r.error ? 'Didn’t finish' : 'Didn’t pass';
  const turned = !now && !next && r && typeof r.ok === 'boolean' && typeof r.before === 'boolean' && r.ok !== r.before ? (r.ok ? 'It didn’t the time before' : 'It did the time before') : '';
  const name = test.text || 'With what normally goes in';
  return (
    <li className="p-3">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 w-4 flex-shrink-0">{now ? <Loader2 className="h-4 w-4 animate-spin text-violet-600" aria-hidden /> : r && !next ? icon(r.ok) : <span className="ml-1 mt-1.5 block h-1.5 w-1.5 rounded-full bg-gray-300" aria-hidden />}</span>
        <div className="min-w-0 flex-1">
          <p className="line-clamp-3 whitespace-pre-wrap break-words text-gray-900">{name}</p>
          <p className="text-xs text-gray-600">{state}{turned && <b className={`font-medium ${r!.ok ? 'text-emerald-800' : 'text-red-800'}`}>. {turned}</b>}{r && !now && !next && [r.seconds ? howLong(r.seconds) : '', r.plan ? 'on your plan' : r.cost ? money(r.cost) : ''].filter(Boolean).map((x) => ` · ${x}`).join('')}</p>
          {!r && test.expect.length > 0 && <ul className="mt-1 list-disc pl-4 text-xs text-gray-600">{test.expect.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {r && !now && !next && (
            <>
              {r.error && <p className="mt-1 break-words text-red-700">{r.error}</p>}
              {r.checks.length > 0 && <ul className="mt-1.5 space-y-1">{r.checks.map((c, i) => <li key={i} className="flex items-start gap-1.5"><span className="mt-0.5">{icon(c.ok)}</span><span className="min-w-0"><span className="sr-only">{c.ok === null ? 'Not checked: ' : c.ok ? 'Yes: ' : 'No: '}</span>{c.expect}{!c.ok && c.why && <span className="block text-xs text-gray-600">{c.why}</span>}</span></li>)}</ul>}
              {r.answer && <details className="mt-1.5"><summary className="cursor-pointer text-xs text-primary hover:underline">What it answered</summary><p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-gray-50 px-3 py-2">{r.answer}</p></details>}
            </>
          )}
        </div>
        {!now && !next && (
          <div className="flex flex-shrink-0">
            {([['Run this one', Play, onRun], ['Change it', Pencil, onEdit], ['Delete it', Trash2, onDelete]] as const).map(([label, Icon, go]) => <button key={label} type="button" title={label} aria-label={`${label}: ${name.slice(0, 60)}`} disabled={off} onClick={go} className="rounded p-1.5 text-gray-500 hover:bg-gray-100 disabled:opacity-40"><Icon className="h-3.5 w-3.5" /></button>)}
          </div>
        )}
      </div>
    </li>
  );
}

function Form({ start, busy, onSave, onCancel }: { start: NewTest; busy: boolean; onSave: (t: NewTest) => void; onCancel: () => void }) {
  const [text, setText] = useState(start.text);
  const [expect, setExpect] = useState(start.expect.join('\n'));
  useEffect(() => { setText(start.text); setExpect(start.expect.join('\n')); }, [start]);
  const lines = expect.split('\n').map((l) => l.trim()).filter(Boolean);
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave({ text: text.trim(), expect: lines }); }}>
      <label className="block"><span className="font-medium text-gray-900">What it is given</span>
        <textarea autoFocus rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="Can I return a kettle I bought three weeks ago?" className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm" /></label>
      <label className="block"><span className="font-medium text-gray-900">What a good answer does</span>
        <textarea rows={3} value={expect} onChange={(e) => setExpect(e.target.value)} placeholder={'Says that it can be returned\nMentions that it has to be unused\n"30 days"'} className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm" />
        <span className="text-xs text-gray-500">One thing on each line, in your own words. Words in “quotes” have to be in it exactly. If it only has to finish, leave this empty.</span></label>
      <div className="flex gap-2">
        <button type="submit" disabled={busy || (!text.trim() && !lines.length)} className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">Save test</button>
        <button type="button" onClick={onCancel} className={BUTTON}>Cancel</button>
      </div>
    </form>
  );
}
