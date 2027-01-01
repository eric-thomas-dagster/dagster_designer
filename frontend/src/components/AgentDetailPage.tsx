import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Lightbulb, PiggyBank } from 'lucide-react';
import { readable, readsFrom, stepLabel, type Step } from '@/lib/agentFlow';
import { howLong, isPartOf, LAST_FAILED, money, standsOut, stepsIn, waysToSpendLess, whyItCosts, within, type AgentHistory, type AgentRun, type Way } from '@/lib/agentHistory';
import { openRun } from '@/lib/runLink';
import { outOf, ratedIn, sinceTheChange } from '@/lib/agentReceipts';
import type { AgentReceipt as Receipt } from '@/services/api';
import { AgentReceipt } from './AgentReceipt';
import { AgentCards, PeriodPicker } from './AgentStats';
import { BackButton } from './BackButton';
import { PageHeader } from './PageHeader';
import { NotSent } from './NotSent';
import { NoRatings, RateAnswer, useRatings } from './RateAnswer';

const PART = 'rounded-lg border border-gray-200 bg-white p-4';
const when = (at: number) => new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const day = (at: number) => new Date(at * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
const TH = 'px-3 py-2 text-left text-xs font-medium text-gray-500';
const TD = 'px-3 py-2 align-top';

const TABS = { overview: 'Overview', better: 'Tests and improvements', settings: 'Settings', costs: 'Time and cost' };
type Tab = keyof typeof TABS;

/** Everything about one agent: how its runs went, what they cost, what it is made of and what it said last. */
export function AgentDetailPage({ name, about, steps, history, reading, problem, days, onDays, actions, onBack, onSpendLess, inOrder = true, better, past, rules, warnings, asking, memory, tests, testing = false, receipts, cantRate = false, dialogs, children }: {
  name: string;
  about?: string;
  /** Its steps, for what each of them does. */
  steps: Step[];
  history?: AgentHistory;
  reading: boolean;
  problem?: string;
  days: number;
  onDays: (days: number) => void;
  actions: ReactNode;
  onBack: () => void;
  /** False when only its steps are known, not which comes first. */
  inOrder?: boolean;
  /** Makes one of the ways to spend less. `label` says what the button does. */
  onSpendLess?: { label: string; run: (way: Way, all: Way[]) => void };
  /** What it may spend, reach and do by itself. */
  rules?: ReactNode;
  warnings?: ReactNode;
  /** Which other agents can ask it, and which it can ask. */
  asking?: ReactNode;
  /** What it remembers about people. */
  memory?: ReactNode;
  /** How its instructions could be better. */
  better?: ReactNode;
  /** What was changed and when, and the way back. */
  past?: ReactNode;
  /** Checks it has to pass. */
  tests?: ReactNode;
  /** A test is being made, from a receipt: the page goes to where that is done. */
  testing?: boolean;
  /** Windows over the page, whichever part of it is open. */
  dialogs?: ReactNode;
  /** Where to read what a run did. `assets`: what the agent saves; the first one stands for it. */
  receipts: { projectId: string; assets: string[]; inputTag?: string; given?: string | null; more?: (receipt: Receipt, close: () => void) => ReactNode };
  /** Nothing keeps a rating of it yet. Its settings say how to change that. */
  cantRate?: boolean | 'checking';
  /** Its picture and last answers. */
  children: ReactNode;
}) {
  const runs = within(history, days);
  const [all, setAll] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  useEffect(() => { if (testing) setTab('better'); }, [testing]);
  const agent = receipts.assets[0];
  const ratings = useRatings(receipts.projectId)?.[agent];
  const rated = ratedIn(runs, ratings), change = sinceTheChange(runs, ratings);
  const spent = stepsIn(runs);
  const whole = spent.reduce((n, s) => n + (s.cost ?? 0), 0);
  const why = whyItCosts(runs, (id) => steps.find((x) => x.id === id));
  const notes = standsOut(runs);
  const ways = waysToSpendLess(runs, (id) => { const s = steps.find((x) => x.id === id); return s ? readsFrom(s) : []; }, inOrder ? steps.map((s) => String(s.id)) : [], (id) => steps.find((x) => x.id === id));
  const tools = spent.flatMap((s) => s.tools).reduce((m, t) => m.set(t.name, (m.get(t.name) ?? 0) + t.times), new Map<string, number>());
  return (
    <NoRatings.Provider value={cantRate === 'checking' ? cantRate : cantRate ? () => { setReceipt(null); setTab('settings'); } : null}>
    <div className="h-full overflow-y-auto bg-gray-50 [scrollbar-gutter:stable]">
      <div className="px-8 pt-6"><BackButton to="Agents" onClick={onBack} /></div>
      <PageHeader title={name} about={about} className="px-8 pb-4 pt-4"><PeriodPicker days={days} onChange={onDays} />{actions}</PageHeader>
      <div className="space-y-4 px-8 pb-8">
        {problem && <p role="alert" className="text-sm text-red-700">Its past runs couldn’t be read. {problem}</p>}
        {reading && <p role="status" className="text-sm text-gray-500">Reading its past runs…</p>}
        <NotSent projectId={receipts.projectId} assets={receipts.assets} />
        {history && <AgentCards runs={runs} days={days} part={isPartOf(history, days)} rated={rated} />}
        <div role="tablist" aria-label="About this agent" className="flex flex-wrap gap-x-5 border-b border-gray-200">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} type="button" role="tab" id={`agent-tab-${t}`} aria-selected={tab === t} aria-controls={`agent-part-${t}`} onClick={() => setTab(t)}
              className={`-mb-px border-b-2 px-1 pb-2 text-sm ${tab === t ? 'border-violet-600 font-medium text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900'}`}>{TABS[t]}</button>
          ))}
        </div>
        {/* All of them stay, so what was typed in one isn't lost by looking at another. */}
        <div role="tabpanel" id="agent-part-overview" aria-labelledby="agent-tab-overview" hidden={tab !== 'overview'} className="space-y-4">
        {(notes.length > 0 || ways.length > 0) && (
          <section aria-label="What stands out" className={`${PART} flex gap-3`}>
            <Lightbulb className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-500" aria-hidden />
            <ul className="space-y-1 text-sm text-gray-800">{notes.map((n) => <li key={n}>{n}{n === LAST_FAILED && <button type="button" onClick={() => openRun(runs[0].run_id)} className="ml-1.5 text-primary hover:underline">See what went wrong</button>}</li>)}{ways.length > 0 && <li>{ways.length === 1 ? 'There is a way to spend less.' : `There are ${ways.length} ways to spend less.`} <button type="button" onClick={() => setTab('costs')} className="font-medium text-primary hover:underline">{ways.length === 1 ? 'See it' : 'See them'}</button></li>}</ul>
          </section>
        )}
        <section aria-label="How it works" className={PART}>
          <h3 className="mb-3 text-sm font-semibold text-gray-900">How it works, and what it said last</h3>
          {children}
        </section>
        {runs.length > 0 && (
          <section aria-label="Its receipts" className={`${PART} overflow-x-auto`}>
            <h3 className="text-sm font-semibold text-gray-900">Receipts</h3>
            <p className="mb-2 text-xs text-gray-500">What each run was given, did and answered.{!cantRate && ' Say whether it was good, and you can see if a change made it better.'}{change && <b className="font-medium text-gray-900"> Since its instructions last changed, {outOf(change.now)} were good. Before that, {outOf(change.before)}.</b>}{change && past && <> <button type="button" onClick={() => setTab('better')} className="text-primary hover:underline">See what changed</button></>}</p>
            <table className="w-full text-sm">
              <thead><tr className="border-b border-gray-200">{['When', 'How it went', 'Good answer?', 'Time', 'Cost', ''].map((h, i) => <th key={i} scope="col" className={TH}>{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100">
                {(all ? runs : runs.slice(0, 10)).map((r) => (
                  <tr key={r.run_id}>
                    <td className={`${TD} whitespace-nowrap text-gray-900`}>{when(r.at)}</td>
                    <td className={`${TD} ${r.ok ? 'text-emerald-700' : 'text-red-700'}`}>{r.ok ? 'Finished' : 'Failed'}</td>
                    <td className={`${TD} py-1.5`}>{Object.keys(r.steps).length > 0 && <RateAnswer small projectId={receipts.projectId} runId={r.run_id} asset={agent} version={r.version} rating={ratings?.[r.run_id]} />}</td>
                    <td className={`${TD} tabular-nums text-gray-700`}>{r.seconds === null ? '—' : howLong(r.seconds)}</td>
                    <td className={`${TD} tabular-nums text-gray-700`}>{r.cost === null ? '—' : `${money(r.cost)}${r.cost_known ? '' : ' or more'}`}</td>
                    <td className={`${TD} text-right`}><button type="button" onClick={() => (r.ok || Object.keys(r.steps).length ? setReceipt(r.run_id) : openRun(r.run_id))} className="whitespace-nowrap text-xs text-primary hover:underline">{r.ok || Object.keys(r.steps).length ? 'See the receipt' : 'See what went wrong'}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {runs.length > 10 && <button type="button" onClick={() => setAll(!all)} className="mt-2 text-xs text-primary hover:underline">{all ? 'Show fewer' : `Show all ${runs.length}`}</button>}
          </section>
        )}
        {history && runs.length === 0 && <p className={`${PART} text-sm text-gray-600`}>It didn’t run in the last {days} days{history.runs.length ? `. The last time was ${when(history.runs[0].at)}` : ''}.</p>}
        </div>
        <div role="tabpanel" id="agent-part-better" aria-labelledby="agent-tab-better" hidden={tab !== 'better'} className="space-y-4">
          {tests}
          {better}
          {past}
        </div>
        <div role="tabpanel" id="agent-part-settings" aria-labelledby="agent-tab-settings" hidden={tab !== 'settings'} className="space-y-4">
          {rules}
          {warnings}
          {asking}
          {memory}
        </div>
        <div role="tabpanel" id="agent-part-costs" aria-labelledby="agent-tab-costs" hidden={tab !== 'costs'} className="space-y-4">
        {ways.length > 0 && (
          <section aria-label="Ways to spend less" className={`${PART} flex gap-3`}>
            <PiggyBank className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" aria-hidden />
            <div><h3 className="mb-1 text-sm font-semibold text-gray-900">Ways to spend less</h3><ul className="list-disc space-y-1 pl-4 text-sm text-gray-800">{ways.map((w) => <li key={w.text}>{w.text}{w.change && onSpendLess && <> <button type="button" onClick={() => onSpendLess.run(w, ways)} className="whitespace-nowrap font-medium text-primary hover:underline">{onSpendLess.label}</button></>}</li>)}</ul></div>
          </section>
        )}
        {runs.length > 1 && <RunBars runs={runs} onOpen={setReceipt} />}
        {spent.length > 0 && (
          <section aria-label="Its steps" className={`${PART} overflow-x-auto`}>
            <h3 className="text-sm font-semibold text-gray-900">Where the time and money go</h3>
            <p className="mb-2 text-xs text-gray-500">Steps that save their answer, over {runs.length} run{runs.length === 1 ? '' : 's'}.</p>
            <table className="w-full text-sm">
              <thead><tr className="border-b border-gray-200">{['Step', 'What it does', 'Model', 'Usual time', 'Usual cost', 'Share of the cost'].map((h) => <th key={h} scope="col" className={TH}>{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100">
                {spent.map((s) => {
                  const op = steps.find((x) => x.id === s.id)?.op;
                  const share = whole > 0 && s.cost !== null ? s.cost / whole : null;
                  return (
                    <Fragment key={s.id}>
                    <tr>
                      <td className={`${TD} font-medium text-gray-900`}>{readable(s.id)}</td>
                      <td className={`${TD} text-gray-600`}>{op ? stepLabel(op) : ''}</td>
                      <td className={`${TD} text-gray-600`}>{s.models.map((m) => m.split('/').pop()).join(', ')}</td>
                      <td className={`${TD} tabular-nums text-gray-700`}>{s.seconds === null ? '—' : howLong(s.seconds)}</td>
                      <td className={`${TD} tabular-nums text-gray-700`}>{s.usualCost === null ? '—' : money(s.usualCost)}</td>
                      <td className={TD}>{share !== null && <span className="flex items-center gap-2"><span className="h-1.5 w-24 overflow-hidden rounded bg-gray-100" aria-hidden><span className="block h-full rounded bg-violet-500" style={{ width: `${share * 100}%` }} /></span><span className="tabular-nums text-gray-700">{Math.round(share * 100)}%</span></span>}</td>
                    </tr>
                    {why[s.id] && <tr className="!border-t-0"><td colSpan={6} className="pb-2 pl-0 pr-3 text-xs text-gray-600"><span className="font-medium text-gray-700">Why: </span>{why[s.id].join(' ')}</td></tr>}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {tools.size > 0 && <p className="mt-3 text-xs text-gray-600">Tools it used: {[...tools].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${readable(t.replace(/^mcp__/, ''))} (${n}×)`).join(', ')}</p>}
          </section>
        )}
          {!spent.length && runs.length < 2 && <p className={`${PART} text-sm text-gray-600`}>What each step takes and costs shows up here once it has run.</p>}
        </div>
        {dialogs}
      </div>
      {receipt && <AgentReceipt projectId={receipts.projectId} name={name} runId={receipt} assets={receipts.assets} inputTag={receipts.inputTag} given={receipts.given} more={receipts.more && ((r) => receipts.more!(r, () => setReceipt(null)))} onClose={() => setReceipt(null)} />}
    </div>
    </NoRatings.Provider>
  );
}

/** A bar for each run, oldest first: what it cost, or how long it took when no price is known. */
function RunBars({ runs, onOpen }: { runs: AgentRun[]; onOpen: (runId: string) => void }) {
  const priced = runs.some((r) => r.cost);
  const [what, setWhat] = useState<'cost' | 'seconds'>(priced ? 'cost' : 'seconds');
  const shown = priced ? what : 'seconds';
  const say = shown === 'cost' ? money : howLong;
  const top = Math.max(...runs.map((r) => r[shown] ?? 0));
  const old = [...runs].reverse();
  if (!top) return null;
  return (
    <section aria-label="Run by run" className={PART}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900">{shown === 'cost' ? 'What each run cost' : 'How long each run took'}</h3>
        {priced && <div role="group" aria-label="Show" className="inline-flex rounded-md bg-gray-100 p-0.5">{([['cost', 'Cost'], ['seconds', 'Time']] as const).map(([k, label]) => <button key={k} type="button" aria-pressed={what === k} onClick={() => setWhat(k)} className={`rounded px-2 py-1 text-xs ${what === k ? 'bg-white font-medium text-gray-900 shadow-sm' : 'text-gray-600'}`}>{label}</button>)}</div>}
      </div>
      <div style={{ maxWidth: Math.max(360, old.length * 30 + 48) }}>
      <div className="flex gap-2">
        <div className="flex h-32 flex-col justify-between text-right text-[11px] tabular-nums text-gray-500" aria-hidden><span>{say(top)}</span><span>0</span></div>
        <div className="flex h-32 flex-1 items-end gap-0.5 border-b border-gray-300">
          {old.map((r) => {
            const v = r[shown];
            return (
              <button key={r.run_id} type="button" onClick={() => onOpen(r.run_id)} title={`${when(r.at)}\n${r.ok ? (v === null ? 'Not known' : say(v)) : `Failed${v === null ? '' : `, ${say(v)}`}`}`} aria-label={`${when(r.at)}: ${r.ok ? (v === null ? 'not known' : say(v)) : 'failed'}`}
                className="group flex h-full max-w-[28px] flex-1 flex-col items-center justify-end">
                {!r.ok && <span className="text-[11px] leading-none text-red-700" aria-hidden>×</span>}
                <span className={`block w-full rounded-t ${r.ok ? 'bg-violet-500 group-hover:bg-violet-700' : 'bg-red-600'}`} style={{ height: `${Math.max(2, ((v ?? 0) / top) * 88)}%` }} />
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-1 flex justify-between pl-10 text-[11px] text-gray-500"><span>{day(old[0].at)}</span><span>{day(runs[0].at)}</span></div>
      </div>
      {runs.some((r) => !r.ok) && <p className="mt-1 text-[11px] text-gray-500">× and red: the run failed.</p>}
    </section>
  );
}
