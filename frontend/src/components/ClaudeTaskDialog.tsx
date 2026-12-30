import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, CircleAlert, Clock, Loader2, Trash2, X } from 'lucide-react';
import type { AgentStarter } from '@/lib/agentStarters';
import { libraryProblem } from '@/lib/agentLookups';
import { claudeStepSince, CLOUD_SINCE } from '@/lib/claudeStep';
import { environmentIn } from '@/lib/agentEnvironment';
import { BEST_CLAUDE, claudeFor, claudeName, CLAUDES } from '@/lib/claudeModels';
import { agentFrom, connectorFor, mergesIn, needsOf, onceADay, whenItRan, type From, type Way } from '@/lib/claudeTask';
import { isProgram, PROGRAMS } from '@/lib/programStep';
import { useProjectStore } from '@/hooks/useProject';
import { describeWhen, isValidCron, whenOf, type When } from '@/lib/quickSchedule';
import { aiApi, claudeTasksApi, type ClaudeTask } from '@/services/api';
import { Field, INPUT_CLASS } from './AgentFields';
import { BackButton } from './BackButton';
import { accountIn, ClaudeAccountPicker, useClaudeAccounts } from './ClaudeAccountPicker';
import { ClaudeSignInButton } from './ClaudeSignInButton';
import { notify } from './Notifications';
import { useAiApps } from './ProgramStepFields';
import { openSettings } from './SettingsDialog';
import { WhenPicker } from './WhenPicker';

/** What the backend says of a task that is paused in Claude. */
const OFF = 'Switched off in Claude';
const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** Where a task is found in each app. Only Claude lets another program read them. */
const FROM: Record<From, { name: string; find: string }> = {
  claude: { name: 'Claude', find: 'Open the task in Claude, copy its instructions, and paste them here.' },
  chatgpt: { name: 'ChatGPT', find: 'In ChatGPT, open Scheduled in the sidebar, open the task, copy its instructions, and paste them here.' },
  gemini: { name: 'Gemini', find: 'In Gemini, open Scheduled in the sidebar, choose Edit under More, copy the instructions, and paste them here.' },
  vibe: { name: 'Mistral Vibe', find: 'In Vibe, open Scheduled in the sidebar, open the task, copy its instructions, and paste them here.' },
};

type Option = [id: Way, title: string, tag: string, about: string];
const OWN = 'It gets what this project gives it: what is connected to';
const AGENT: Option = ['dagster', 'An agent in this project', 'Fully moved over', 'With any AI model, and an API key for it. You connect each service here once. It runs anywhere, also on Dagster+, and every step, tool and cost is kept.'];
const OPTIONS: Record<From, Option[]> = {
  claude: [
    ['claude', 'Your Claude, on this computer', 'Quickest to try', 'On your Claude plan, with what is already connected to it. This computer has to be on when it runs.'],
    ['cloud', 'Your Claude, in its own cloud', 'Works on Dagster+', 'The task stays as it is in Claude, and Dagster starts it and waits for the file it saves in GitHub. You make a start token in Claude once. Claude doesn’t report what a run cost or which tools it used.'],
    AGENT,
  ],
  chatgpt: [['codex', 'Your ChatGPT, on this computer', 'Quickest to try', `Through Codex, OpenAI’s own agent, on your ChatGPT plan. This computer has to be on when it runs. ${OWN} ChatGPT stays there.`], AGENT],
  gemini: [AGENT],
  vibe: [['vibe', 'Your Vibe, on this computer', 'Quickest to try', `On your Vibe plan. This computer has to be on when it runs. ${OWN} Vibe stays there.`], AGENT],
};

const GAINS: [string, string][] = [
  ['Every run is kept', 'What it answered, which tools it used, how long it took and what it cost, one for every day. A bad day can be done again.'],
  ['You hear when it goes wrong', 'A Slack message or an email when a run fails or never came, instead of finding out the next morning.'],
  ['Its answer is checked', 'Add a check, such as “every section is filled in”. A bad answer stops there and isn’t sent on.'],
  ['Its answer is used', 'Other steps can read it: save it in a table, build a page, or start the next agent when it’s done.'],
  ['It starts when there is work', 'At a set time, when a file arrives, or after another step. Not only by the clock.'],
  ['You can change AI', 'From Claude to ChatGPT, Mistral or an open model, and back. The instructions, tools and schedule stay.'],
  ['It runs where your company wants', 'On this computer, on Dagster+, or on your own servers (a Hybrid deployment), next to databases that can’t be reached from outside.'],
  ['Your team can see it', 'Colleagues see what runs, what it costs and what failed, and changes go through GitHub.'],
];

/** Turns a scheduled Claude task into an agent: pick or paste it, look it over, then it opens on the canvas. */
export function ClaudeTaskDialog({ from: startFrom = 'claude', onClose, onReady }: { from?: From; onClose: () => void; onReady: (starter: AgentStarter) => void }) {
  const refresh = useQueryClient();
  const { data: tasks, error } = useQuery({ queryKey: ['claude-tasks'], queryFn: claudeTasksApi.list, refetchInterval: 5000, retry: 1 });
  const { data: ai } = useQuery({ queryKey: ['ai-providers'], queryFn: () => aiApi.providers(true), staleTime: 30_000 });
  const [reading, setReading] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [open, setOpen] = useState(startFrom !== 'claude');
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [scheduled, setScheduled] = useState(true);
  const [split, setSplit] = useState(true);
  const [when, setWhen] = useState<When>(() => whenOf('0 7 * * *'));
  const [timezone, setTimezone] = useState(HERE);
  const [known, setKnown] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [picked, setPicked] = useState<ClaudeTask | null>(null);
  const [model, setModel] = useState(BEST_CLAUDE);

  const [accountFolder, setAccountFolder] = useState<string | undefined>();
  const { data: accounts } = useClaudeAccounts();
  const account = accountIn(accounts, accountFolder);

  const [from, setFrom] = useState<From>(startFrom);
  const look = (task: ClaudeTask | null, source: From = 'claude') => {
    setFrom(source);
    if (task) setAccountFolder(task.account ? accounts?.find((a) => a.id === task.account)?.folder : undefined);
    const ran = whenItRan(task);
    setName(task?.name ?? '');
    setPrompt(task?.prompt ?? '');
    setWhen(ran ?? whenOf('0 7 * * *'));
    setTimezone((ran && task?.time_zone) || HERE);
    setKnown(!!ran);
    setFolder(task?.folder ?? null);
    setPicked(task);
    setModel(claudeFor(task?.model));
    setWay(null);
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
  const { data: oldForCloud } = useQuery({ queryKey: ['library-problem', projectId, CLOUD_SINCE], queryFn: () => libraryProblem(projectId, CLOUD_SINCE), enabled: !!projectId, staleTime: 60_000 });
  const noCloud = picked?.from === 'this_computer' ? 'This task runs on this computer, so it isn’t in Claude’s cloud. Make a cloud task of it in Claude first.' : oldForCloud?.message ?? null;
  const apps = useAiApps();
  const notHere = (op: string) => apps?.find((a) => a.id === op && !a.found);
  const absent = (op: string) => (notHere(op) ? `${PROGRAMS[op].app} isn’t on this computer. Install it first, then open this again.` : oldForCloud?.message ?? null);
  const problems: Record<Way, string | null> = { claude: cannot, cloud: noCloud, codex: absent('codex'), vibe: absent('vibe'), dagster: null };
  const [chosen, setWay] = useState<Way | null>(null);
  const way: Way = chosen && !problems[chosen] ? chosen : problems[OPTIONS[from][0][0]] ? 'dagster' : OPTIONS[from][0][0];
  const needs = needsOf(prompt).map((n) => {
    if (way === 'dagster') return n;
    if (way === 'cloud') return { ...n, ready: true, how: 'As it is in Claude today.' };
    if (n.id === 'web') return { ...n, ready: true, how: `${isProgram(way) ? PROGRAMS[way].app : 'Claude'} does this by itself.` };
    if (isProgram(way)) return n;
    if (n.id === 'github') return { ...n, ready: true, how: folder ? `Claude works in ${folder} and saves with git.` : picked?.repository ? `On the next page, pick a GitHub connection that may change ${picked.repository}. Claude gets a fresh copy, and what it changes is saved there.${mergesIn(prompt) ? ` It may ${mergesIn(prompt) === 'merge' ? 'open pull requests and merge its own' : 'open pull requests'}, as its instructions say.` : ''}` : 'On the next page, fill in the GitHub repository. Claude gets a fresh copy, and what it changes is saved there.' };
    const c = connectorFor(n, connectors);
    return c ? { ...n, ready: true, how: `Connected to your Claude. It may look${n.id === 'gmail' && /\bdrafts?\b/i.test(prompt) ? ' and write drafts' : ''}; you can allow more on the next page.` }
      : { ...n, ready: false, how: asking ? 'Asking Claude whether it’s connected…' : 'Not connected to your Claude. On the next page, sign in to it for this project, or connect it in Claude’s settings and open this again.' };
  });
  const { keys, commands } = environmentIn(prompt);
  if (way === 'claude' && commands.length) {
    needs.push({ id: 'commands', label: 'Running commands', ready: true, how: `It may run ${commands.join(', ')}. The next page says which programs are missing.` });
    if (keys.length) needs.push({ id: 'keys', label: keys.length === 1 ? 'A key' : 'Keys', ready: false, how: `Claude doesn’t hand over their values. Paste ${keys.join(', ')} on the next page.` });
  }
  const possible = !scheduled || onceADay(when);
  const daily = split && possible;
  const cronWrong = scheduled && when.cadence === 'custom' && !isValidCron(when.cron);
  const missing = !name.trim() ? 'Give it a name.' : way !== 'cloud' && !prompt.trim() ? 'Paste the prompt.' : null;

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[980px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4">
            <Dialog.Title className="text-lg font-semibold text-gray-900">Bring over a scheduled task</Dialog.Title>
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
                  <p className="mt-1">ChatGPT, Gemini and Mistral Vibe don’t let other programs read your tasks, so copy the instructions from there.</p>
                  <button type="button" onClick={() => look(null, 'chatgpt')} className="mt-2 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-gray-700 hover:bg-gray-50">Paste a task</button>
                </section>
              </div>
            ) : (
              <div className="space-y-5 px-6 py-5 text-sm text-gray-700">
                <BackButton to="All tasks" onClick={() => setOpen(false)} />
                {!picked && (
                  <fieldset>
                    <legend className="mb-1.5 font-medium text-gray-900">Where is it from?</legend>
                    <div className="flex flex-wrap gap-2">
                      {(Object.keys(FROM) as From[]).map((f) => (
                        <label key={f} className={`cursor-pointer rounded-md border px-3 py-1.5 focus-within:ring-2 focus-within:ring-violet-400 ${from === f ? 'border-violet-500 bg-violet-50 text-violet-900' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'}`}>
                          <input type="radio" name="from" className="sr-only" checked={from === f} onChange={() => { setFrom(f); setWay(null); }} />{FROM[f].name}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                )}
                <label className="block font-medium text-gray-900">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Daily prospect brief" className={`${INPUT} mt-1 font-normal`} /></label>
                <label className="block font-medium text-gray-900">Instructions
                  {!picked && <span className="block text-xs font-normal text-gray-500">{FROM[from].find}</span>}
                  <textarea rows={12} value={prompt} onChange={(e) => setPrompt(e.target.value)} readOnly={way === 'cloud'} placeholder="Paste the whole prompt" className={`${INPUT} mt-1 font-normal leading-relaxed ${way === 'cloud' ? 'text-gray-500' : ''}`} />
                  {way === 'cloud' && <span className="mt-1 block text-xs font-normal text-gray-500">These stay in Claude. Change them there.</span>}
                </label>
                <fieldset>
                  <legend className="mb-1.5 font-medium text-gray-900">Who does the work?</legend>
                  <div className="space-y-2">
                    {OPTIONS[from].map(([id, title, tag, about]) => (
                      <label key={id} className={`flex items-start gap-2 rounded-md border p-3 ${way === id ? 'border-violet-500 bg-violet-50' : 'border-gray-200'} ${problems[id] ? 'opacity-70' : 'cursor-pointer'}`}>
                        <input type="radio" name="way" className="mt-0.5" checked={way === id} disabled={!!problems[id]} onChange={() => setWay(id)} />
                        <span><span className="block font-medium text-gray-900">{title} <span className="ml-1 rounded bg-gray-100 px-1.5 py-0.5 text-xs font-normal text-gray-700">{tag}</span></span>{problems[id] ?? about}{isProgram(id) && notHere(id) && <> <a href={notHere(id)!.get} target="_blank" rel="noreferrer" className="text-primary hover:underline">How to install it</a></>}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                {way === 'claude' && ai?.claude_code_installed && (!old || accountFolder) && <ClaudeAccountPicker label="Your Claude account" folder={accountFolder} onChange={setAccountFolder} />}
                {way === 'claude' && (
                  <Field label="Claude model" help={picked?.model ? `In Claude it runs on ${claudeName(picked.model)}.` : picked ? 'Claude doesn’t say which model this task runs on.' : undefined}>
                    <select value={model} onChange={(e) => setModel(e.target.value)} className={INPUT_CLASS}>
                      {[...new Set([...CLAUDES.map(([id]) => id), ...(picked?.model ? [picked.model] : []), model])].map((m) => <option key={m} value={m}>{claudeName(m)}</option>)}
                    </select>
                  </Field>
                )}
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
                  {scheduled && <p className="mt-2 flex items-start gap-1.5 text-xs text-gray-500"><Clock className="mt-px h-3.5 w-3.5 shrink-0" /> The schedule starts switched off, so it doesn’t run twice. When you’re happy with it, switch it on under Schedules &amp; triggers {' '}{way === 'cloud' ? 'and take only the schedule away in Claude: a paused task can’t be started.' : `and pause the one in ${FROM[from].name}.`}</p>}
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
              <p className="text-gray-600">{open && from !== 'claude' ? `${FROM[from].name} runs its scheduled tasks on its own servers, so your computer can be off. ${isProgram(OPTIONS[from][0][0]) ? `If ${PROGRAMS[OPTIONS[from][0][0]].app} does the work on this computer, it has to be on.` : 'Here it becomes an agent of this project: for one that also runs with your computer off, publish the project to Dagster+. You can pick a Gemini model for it, with a key from Google AI Studio.'}` : <>Claude can also run scheduled tasks by itself: on its own servers, on this computer while the app is open, or on your company’s servers if an owner of a Team or Enterprise plan sets that up. Its own servers cost nothing extra, but every run counts toward your plan’s limits. If your Claude does the work on this computer, it has to be on.</>}</p>
            </aside>
          </div>
          {open && (
            <div className="flex items-center justify-end gap-3 border-t border-gray-200 px-6 py-4">
              <span role="status" className="mr-auto text-xs text-gray-500">{missing ?? 'Next: set up what it needs, and try it. Nothing is added yet.'}</span>
              <button type="button" disabled={!!missing || cronWrong || (way === 'claude' && asking)} onClick={() => onReady(agentFrom({ name, prompt, daily, when, timezone, scheduled, way, connectors, folder, account: accountFolder, model, cloudId: picked?.cloud_id, repository: picked?.repository, today: new Date().toLocaleDateString('en-CA', { timeZone: timezone }) }))}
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
