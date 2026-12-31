import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2, Wand2 } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type AgentSuggestion } from '@/services/api';
import { AiProblem, noAiYet } from './NeedsAi';
import { openSettings } from './SettingsDialog';

const said = (e: unknown) => (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || friendlyError((e as Error)?.message ?? String(e)).summary;
const FIELD: Record<string, string> = { system_prompt: 'Instructions', prompt_template: 'What it is asked', goal_template: 'Its goal' };

/** What an agent's last runs wasted or got wrong, and changes to its instructions to pick from. AI is only asked on the button. */
export function AgentAdviceCard({ projectId, of, assets, label, onUse }: {
  projectId: string; of: { component?: string; code_location?: string; agent?: string }; assets: string[];
  /** What the button does with this many of them. */
  label: (n: number) => string;
  onUse: (picked: AgentSuggestion[]) => void;
}) {
  const [says, setSays] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const { data: seen, error: unread, refetch } = useQuery({
    queryKey: ['agent-advice', projectId, of, assets], queryFn: () => agentsApi.advice(projectId, { ...of, assets }), enabled: assets.length > 0, staleTime: 60_000, retry: false,
    refetchInterval: (q) => (q.state.data && !q.state.data.ready ? 5_000 : false),
  });
  const ask = useMutation({
    mutationFn: () => agentsApi.advice(projectId, { ...of, assets, says, ask: true }),
    onSuccess: (d) => setPicked((d.suggestions ?? []).flatMap((s, i) => (s.edits.length && !s.rules.length ? [i] : []))),
  });
  const noGitHub = !!ask.error && /sign in to github first/i.test(said(ask.error));
  const otherAccount = !!ask.error && !noGitHub && /sign in to github/i.test(said(ask.error));
  const all = ask.data?.suggestions ?? [];
  const chosen = all.filter((s, i) => picked.includes(i) && s.edits.length > 0);
  const several = new Set([...(seen?.found ?? []), ...all].flatMap((x) => (x.step ? [x.step] : []))).size > 1;
  return (
    <section aria-label="How it could do better" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <Wand2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
      <div className="min-w-0 flex-1 space-y-3 text-sm text-gray-800">
        <div>
          <h3 className="mb-1 font-semibold text-gray-900">How it could do better</h3>
          {!!seen?.found.length && <ul className="list-disc space-y-1 pl-4">{seen.found.map((f) => <li key={f.step + f.kind} className="break-words">{several && f.step && <b className="font-medium">{readable(f.step)}: </b>}{f.text}</li>)}</ul>}
          {seen?.ready && !seen.found.length && <p className="text-gray-600">{seen.runs ? `Nothing stands out in its last ${seen.runs === 1 ? 'run' : `${seen.runs} runs`}.` : 'It hasn’t saved a run yet, so there is nothing to learn from. Run it first, or say here what it gets wrong.'}</p>}
          {!!unread && <p role="alert" className="text-red-700">Its runs couldn’t be read: {said(unread)} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
        </div>
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); ask.mutate(); }}>
          <input value={says} onChange={(e) => setSays(e.target.value)} disabled={ask.isPending} aria-label="What does it get wrong?" placeholder="What does it get wrong? (optional)" className="min-w-[16rem] flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm" />
          <button type="submit" disabled={ask.isPending || !seen?.ready || (!seen.runs && !says.trim())} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-violet-300 bg-violet-50 px-3 py-1.5 text-sm text-violet-800 hover:bg-violet-100 disabled:opacity-50">
            {ask.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{ask.isPending ? 'Reading its runs…' : ask.data ? 'Look again' : 'Suggest improvements'}
          </button>
        </form>
        {noAiYet(ask.error) ? <AiProblem error={ask.error} again={() => ask.mutate()} /> : ask.error && <p role="alert" className="text-red-700">{noGitHub ? <>Its instructions are in its repository. Sign in to GitHub first, so they can be read. <button type="button" onClick={() => openSettings('github')} className="text-primary underline">Sign in</button></> : said(ask.error)}{otherAccount && <> <button type="button" onClick={() => openSettings('github')} className="text-primary underline">Open GitHub settings</button></>}</p>}
        {ask.data && !ask.isPending && !all.length && <p role="status" className="text-gray-600">Its instructions fit what it did. Nothing to change.</p>}
        {!ask.isPending && all.length > 0 && (
          <>
            <ul className="space-y-3">
              {all.map((s, i) => (
                <li key={i} className="rounded-md border border-gray-200 p-3">
                  <label className="flex items-start gap-2">
                    {s.edits.length > 0 && <input type="checkbox" className="mt-0.5" checked={picked.includes(i)} onChange={() => setPicked(picked.includes(i) ? picked.filter((x) => x !== i) : [...picked, i])} />}
                    <span className="min-w-0"><span className="font-medium text-gray-900">{several && `${readable(s.step)}: `}{s.title}</span>{s.helps.map((h) => <span key={h} className="ml-2 whitespace-nowrap rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-800">{h}</span>)}
                      <span className="block text-gray-600">{s.why}</span></span>
                  </label>
                  {s.edits.map((e, j) => (
                    <div key={j} className="mt-2 text-xs">
                      <p className="mb-1 text-gray-500">{FIELD[e.field] ?? readable(e.field)}{!e.find && ', added at the end'}</p>
                      {e.find && <p className="whitespace-pre-wrap break-words rounded-t bg-red-50 px-2 py-1 text-red-900"><span className="sr-only">Now: </span>− {e.find}</p>}
                      {e.replace.trim() && <p className="whitespace-pre-wrap break-words rounded-b bg-emerald-50 px-2 py-1 text-emerald-900"><span className="sr-only">New: </span>+ {e.replace.trim()}</p>}
                    </div>
                  ))}
                  {s.rules.length > 0 && <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-800"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden />This changes a rule you gave it: “{s.rules[0]}”{s.rules.length > 1 && ` and ${s.rules.length - 1} more.`} Pick it only if you agree.</p>}
                  {!s.edits.length && <p className="mt-1 text-xs text-gray-500">This is a setting, so change it yourself if you agree.</p>}
                </li>
              ))}
            </ul>
            {all.some((s) => s.edits.length) && <div className="flex flex-wrap items-center gap-3"><button type="button" disabled={!chosen.length} onClick={() => onUse(chosen)} className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">{chosen.length ? label(chosen.length) : 'Pick a change first'}</button>
              <span className="text-xs text-gray-500">Nothing changes until you save it. Try it first, and compare the answers.</span></div>}
          </>
        )}
      </div>
    </section>
  );
}
