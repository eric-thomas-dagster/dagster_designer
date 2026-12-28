import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, CircleAlert, Clock, Loader2, Trash2, X } from 'lucide-react';
import type { AgentStarter } from '@/lib/agentStarters';
import { libraryProblem } from '@/lib/agentLookups';
import { claudeStepSince } from '@/lib/claudeStep';
import { agentFrom, connectorFor, needsOf, onceADay, whenItRan, type Way } from '@/lib/claudeTask';
import { useProjectStore } from '@/hooks/useProject';
import { describeWhen, isValidCron, whenOf, type When } from '@/lib/quickSchedule';
import { aiApi, claudeTasksApi, type ClaudeTask } from '@/services/api';
import { BackButton } from './BackButton';
import { accountIn, ClaudeAccountPicker, useClaudeAccounts } from './ClaudeAccountPicker';
import { ClaudeSignInButton } from './ClaudeSignInButton';
import { notify } from './Notifications';
import { openSettings } from './SettingsDialog';
import { WhenPicker } from './WhenPicker';

/** What the backend says of a task that is paused in Claude. */
const OFF = 'Switched off in Claude';
const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const GAINS: [string, string][] = [
  ['Every run is kept', 'What it answered, which tools it used, how long it took and what it cost, one for every day. A bad day can be done again.'],
  ['You hear when it goes wrong', 'A Slack message or an email when a run fails or never came, instead of finding out the next morning.'],
  ['Its answer is checked', 'Add a check, such as “every section is filled in”. A bad answer stops there and isn’t sent on.'],
  ['Its answer is used', 'Other steps can read it: save it in a table, build a page, or start the next agent when it’s done.'],
  ['It starts when there is work', 'At a set time, when a file arrives, or after another step. Not only by the clock.'],
  ['It runs where your company wants', 'On this computer, on Dagster+, or on your own servers (a Hybrid deployment), next to databases that can’t be reached from outside.'],
  ['Your team can see it', 'Colleagues see what runs, what it costs and what failed, and changes go through GitHub.'],
];

/** Turns a scheduled Claude task into an agent: pick or paste it, look it over, then it opens on the canvas. */
export function ClaudeTaskDialog({ onClose, onReady }: { onClose: () => void; onReady: (starter: AgentStarter) => void }) {
  const refresh = useQueryClient();
  const { data: tasks, error } = useQuery({ queryKey: ['claude-tasks'], queryFn: claudeTasksApi.list, refetchInterval: 5000, retry: 1 });
  const { data: ai } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(true), staleTime: 30_000 });
  const [reading, setReading] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [scheduled, setScheduled] = useState(true);
  const [split, setSplit] = useState(true);
  const [when, setWhen] = useState<When>(() => whenOf('0 7 * * *'));
  const [timezone, setTimezone] = useState(HERE);
  const [known, setKnown] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);

  const [accountFolder, setAccountFolder] = useState<string | undefined>();
  const { data: accounts } = useClaudeAccounts();
  const account = accountIn(accounts, accountFolder);

  const look = (task: ClaudeTask | null) => {
    if (task) setAccountFolder(task.account ? accounts?.find((a) => a.id === task.account)?.folder : undefined);
    const ran = whenItRan(task);
    setName(task?.name ?? '');
    setPrompt(task?.prompt ?? '');
    setWhen(ran ?? whenOf('0 7 * * *'));
    setTimezone((ran && task?.time_zone) || HERE);
    setKnown(!!ran);
    setFolder(task?.folder ?? null);
    setOpen(true);
  };
  const forget = async (task: ClaudeTask) => {
    try { refresh.setQueryData(['claude-tasks'], await claudeTasksApi.forget(task.id)); } catch (e) { notify.problem(e, { title: 'It wasn’t taken off the list' }); }
  };
  const read = async () => {
    setReading(true); setSaid(null);
    try {
      const { tasks: now, found } = await claudeTasksApi.read(account?.id);
      refresh.setQueryData(['claude-tasks'], now);
      setSaid(found ? `Found ${found} in this account. Is one missing? It may be in another Claude account: pick or add that one above.` : 'This account has no scheduled tasks. If yours is in another account, pick or add that one above.');
    } catch (e) { notify.problem(e, { title: 'Your tasks couldn’t be read' }); } finally { setReading(false); }
  };
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const since = claudeStepSince(accountFolder);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, since], queryFn: () => libraryProblem(projectId, since), enabled: !!projectId, staleTime: 60_000 });
  const signedIn = accountFolder ? account?.signed_in === true : ai?.claude_code_signed_in === true;
  // Asked for as soon as the window opens: it takes a few seconds.
  const { data: connectors, isLoading: asking } = useQuery({ queryKey: ['claude-connectors', account?.id ?? ''], queryFn: () => claudeTasksApi.connectors(account?.id), enabled: signedIn, staleTime: 10 * 60_000, retry: false });
  const cannot = ai?.claude_code_installed === false ? 'Claude Code isn’t on this computer.' : ai && !signedIn ? (accountFolder ? 'Sign in to that Claude account first.' : 'Sign in to Claude Code first, under Settings.') : old?.message ?? null;
  const [picked, setWay] = useState<Way | null>(null);
  const way: Way = cannot ? 'dagster' : picked ?? 'claude';
  const needs = needsOf(prompt).map((n) => {
    if (way === 'dagster') return n;
    if (n.id === 'web') return { ...n, ready: true, how: 'Claude does this by itself.' };
    if (n.id === 'github') return { ...n, ready: true, how: folder ? `Claude works in ${folder} and saves with git.` : 'On the next page, pick the folder on this computer that holds the repository. Claude works there and saves with git.' };
    const c = connectorFor(n, connectors);
    return c ? { ...n, ready: true, how: `Connected to your Claude. It may look${n.id === 'gmail' && /\bdrafts?\b/i.test(prompt) ? ' and write drafts' : ''}; you can allow more on the next page.` }
      : { ...n, ready: false, how: asking ? 'Asking Claude whether it’s connected…' : 'Not connected to your Claude. Connect it in Claude’s settings, then open this again.' };
  });
  const possible = !scheduled || onceADay(when);
  const daily = split && possible;
  const cronWrong = scheduled && when.cadence === 'custom' && !isValidCron(when.cron);
  const missing = !name.trim() ? 'Give it a name.' : !prompt.trim() ? 'Paste the prompt.' : null;

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[980px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4">
            <Dialog.Title className="text-lg font-semibold text-gray-900">Bring over a Claude task</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[1fr_320px]">
            {!open ? (
              <div className="space-y-6 px-6 py-5 text-sm text-gray-700">
                {!!tasks?.length && (
                  <section aria-label="Found tasks">
                    <h3 className="mb-2 font-semibold text-gray-900">Pick one</h3>
                    <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
                      {tasks.map((t) => {
                        const ran = whenItRan(t);
                        return (
                          <li key={t.id} className="flex items-center gap-2 px-3 py-2.5">
                            <button type="button" onClick={() => look(t)} className="group min-w-0 flex-1 text-left">
                              <span className="block font-medium text-gray-900 group-hover:underline">{t.name}</span>
                              <span className="block truncate text-xs text-gray-500">{t.app ? `${t.app === 'Cowork' ? 'Cowork' : 'Claude app'}, on this computer. ` : ''}{ran ? describeWhen(ran) + (t.time_zone && t.time_zone !== HERE ? ` (${t.time_zone})` : '') + (t.description === OFF ? `. ${OFF}.` : '') : t.description || t.prompt}</span>
                            </button>
                            {t.from === 'claude_code' && <button type="button" onClick={() => void forget(t)} aria-label={`Take ${t.name} off the list`} title="Take it off this list" className="rounded p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><Trash2 className="h-4 w-4" /></button>}
                            <button type="button" onClick={() => look(t)} aria-label={`Look at ${t.name}`} className="rounded p-1.5 text-gray-500 hover:bg-gray-100"><ArrowRight className="h-4 w-4" /></button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}
                {error && <p role="alert" className="text-red-700">The list couldn’t be read. You can still paste a task.</p>}
                <section aria-label="From your Claude account">
                  <h3 className="font-semibold text-gray-900">{tasks?.length ? 'Look again' : 'Read them from your Claude account'}</h3>
                  {ai?.claude_code_installed !== false && <div className="mt-2 max-w-md"><ClaudeAccountPicker folder={accountFolder} onChange={(f) => { setAccountFolder(f); setSaid(null); }} /></div>}
                  {ai?.claude_code_installed === false ? (
                    <p className="mt-1">Designer reads them through Claude Code, which isn’t on this computer. <button type="button" onClick={() => openSettings('ai')} className="text-primary hover:underline">How to install it</button></p>
                  ) : ai?.claude_code_signed_in === false && !accountFolder ? (
                    <div className="mt-1 space-y-2"><p>Sign in once with your Claude account. Designer only looks: nothing in Claude changes.</p><ClaudeSignInButton onSignedIn={() => { void refresh.invalidateQueries({ queryKey: ['ai-providers'] }); void read(); }} /></div>
                  ) : (
                    <>
                      <p className="mt-1">Designer only looks: nothing in Claude changes.</p>
                      <button type="button" disabled={reading || !signedIn} onClick={() => void read()} className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-primary-foreground hover:bg-accent disabled:opacity-60">
                        {reading && <Loader2 className="h-4 w-4 animate-spin" />} {reading ? 'Asking Claude…' : 'Read my Claude tasks'}
                      </button>
                    </>
                  )}
                  <p role="status" className="mt-1.5 text-xs text-gray-500">{said ?? 'Only the tasks of the account picked above.'}</p>
                </section>
                <section aria-label="Paste one">
                  <h3 className="font-semibold text-gray-900">Or paste one</h3>
                  <p className="mt-1">Open the task in Claude, copy its instructions, and paste them on the next page.</p>
                  <button type="button" onClick={() => look(null)} className="mt-2 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-gray-700 hover:bg-gray-50">Paste a task</button>
                </section>
              </div>
            ) : (
              <div className="space-y-5 px-6 py-5 text-sm text-gray-700">
                <BackButton to="All tasks" onClick={() => setOpen(false)} />
                <label className="block font-medium text-gray-900">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Daily prospect brief" className={`${INPUT} mt-1 font-normal`} /></label>
                <label className="block font-medium text-gray-900">Instructions
                  <textarea rows={12} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Paste the whole prompt" className={`${INPUT} mt-1 font-normal leading-relaxed`} />
                </label>
                <fieldset>
                  <legend className="mb-1.5 font-medium text-gray-900">Who does the work?</legend>
                  <div className="space-y-2">
                    {([
                      ['claude', 'Your Claude, started by Dagster', cannot ?? 'On your Claude plan, with what is already connected to it. It runs on a computer where Claude Code is signed in, such as this one.'],
                      ['dagster', 'An agent in this project', 'With any AI model, and an API key for it. You connect each service here once. It runs anywhere, also on Dagster+.'],
                    ] as [Way, string, string][]).map(([id, title, about]) => (
                      <label key={id} className={`flex items-start gap-2 rounded-md border p-3 ${way === id ? 'border-violet-500 bg-violet-50' : 'border-gray-200'} ${id === 'claude' && cannot ? 'opacity-70' : 'cursor-pointer'}`}>
                        <input type="radio" name="way" className="mt-0.5" checked={way === id} disabled={id === 'claude' && !!cannot} onChange={() => setWay(id)} />
                        <span><span className="block font-medium text-gray-900">{title}</span>{about}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                {ai?.claude_code_installed && (!old || accountFolder) && <ClaudeAccountPicker label="Your Claude account" folder={accountFolder} onChange={setAccountFolder} />}
                {needs.length > 0 && (
                  <section aria-label="What it uses">
                    <h3 className="mb-1.5 font-medium text-gray-900">What it seems to use</h3>
                    <ul className="space-y-1.5">
                      {needs.map((n) => (
                        <li key={n.id} className="flex items-start gap-2">
                          {n.ready ? <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="Can be added" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-label="Not possible yet" />}
                          <span><span className="font-medium text-gray-900">{n.label}.</span> {n.how}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                <section aria-label="When it runs">
                  <label className="mb-2 flex items-center gap-2 font-medium text-gray-900"><input type="checkbox" checked={scheduled} onChange={(e) => setScheduled(e.target.checked)} /> Run it by itself{known ? ', like in Claude' : ''}</label>
                  {scheduled && <WhenPicker when={when} setWhen={(next) => setWhen(next)} timezone={timezone} setTimezone={setTimezone} />}
                  {scheduled && <p className="mt-2 flex items-start gap-1.5 text-xs text-gray-500"><Clock className="mt-px h-3.5 w-3.5 shrink-0" /> The schedule starts switched off, so it doesn’t run twice. When you’re happy with it, switch it on under Schedules &amp; triggers and pause the one in Claude.</p>}
                </section>
                <section aria-label="One result a day">
                  <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={daily} disabled={!possible} onChange={(e) => setSplit(e.target.checked)} />
                    <span><span className="font-medium text-gray-900">Keep each day apart</span>
                      <span className="block text-gray-500">{possible ? 'Every day keeps its own result, you can do one day again, and the agent is told which day it is working on.' : 'Only for something that runs once a day or less. Without it, the agent isn’t told what day it is.'}</span></span>
                  </label>
                </section>
              </div>
            )}
            <aside aria-label="What you gain" className="border-t border-gray-200 bg-gray-50 px-5 py-5 text-sm md:border-l md:border-t-0">
              <h3 className="mb-3 font-semibold text-gray-900">What you gain in Dagster</h3>
              <dl className="space-y-3">
                {GAINS.map(([what, why]) => <div key={what}><dt className="font-medium text-gray-900">{what}</dt><dd className="text-gray-600">{why}</dd></div>)}
              </dl>
              <h3 className="mb-1 mt-5 font-semibold text-gray-900">What to know first</h3>
              <p className="text-gray-600">Claude can also run scheduled tasks by itself: on its own servers, on this computer while the app is open, or on your company’s servers if an owner of a Team or Enterprise plan sets that up. Its own servers cost nothing extra, but every run counts toward your plan’s limits. If your Claude does the work here, this computer has to be on.</p>
            </aside>
          </div>
          {open && (
            <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-6 py-4">
              <span role="status" className="mr-auto text-xs text-gray-500">{missing ?? 'Next: look over what it may use and try it. Nothing is added yet.'}</span>
              <button type="button" disabled={!!missing || cronWrong || (way === 'claude' && asking)} onClick={() => onReady(agentFrom({ name, prompt, daily, when, timezone, scheduled, way, connectors, folder, account: accountFolder, today: new Date().toLocaleDateString('en-CA', { timeZone: timezone }) }))}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
                Continue
              </button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
