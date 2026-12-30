import { useEffect, useRef, useState } from 'react';
import { Code2, Loader2, Radio, Send, Sparkles, X } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { runsApi } from '@/services/api';
import { openSettings } from './SettingsDialog';
import { SimpleMarkdown } from './SimpleMarkdown';
import { RunFix } from './RunFix';

interface Turn { role: 'user' | 'assistant'; content: string; looked?: string[]; read?: Array<{ file: string; line: number | null; url: string | null }>; note?: string | null }

/** What happened in a run, told in plain words from its log, and room to ask more about it. */
export function RunStory({ projectId, runId, onClose, failed = false, live = false, name = 'this run' }: { projectId: string; runId: string; onClose: () => void; failed?: boolean; live?: boolean; name?: string }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; needsAi: boolean; again?: string } | null>(null);
  const [question, setQuestion] = useState('');
  const here = useRef(true);
  const end = useRef<HTMLDivElement | null>(null);

  const ask = async (q?: string) => {
    if (busy) return;
    const before = turns;
    setBusy(true); setProblem(null); setQuestion('');
    if (q) setTurns([...before, { role: 'user', content: q }]);
    try {
      const r = await runsApi.explain(projectId, runId, q, before.map(({ role, content }) => ({ role, content })));
      if (here.current) setTurns((now) => [...now, { role: 'assistant', content: r.answer, looked: r.tools_used, read: r.read, note: r.code_note }]);
    } catch (e: any) {
      if (!here.current) return;
      const detail = e?.response?.data?.detail ?? e?.message ?? String(e);
      const needsAi = e?.response?.status === 400 && /API key/i.test(String(detail));
      setTurns(before);
      if (q) setQuestion(q);
      setProblem({ text: needsAi ? 'This needs an AI model. Add a key in Settings, or turn on Claude Code, Codex or Mistral Vibe there.' : friendlyError(detail).summary, needsAi, again: q });
    } finally {
      if (here.current) setBusy(false);
    }
  };
  // Asked for once, also when React mounts it twice while developing.
  const asked = useRef(false);
  useEffect(() => {
    here.current = true;
    if (!asked.current) { asked.current = true; void ask(); }
    return () => { here.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { if (turns.length > 1) end.current?.scrollIntoView?.({ block: 'nearest' }); }, [turns.length, busy]);

  return (
    <section aria-label="What happened" className="flex max-h-[55%] flex-shrink-0 flex-col border-b border-indigo-200 bg-indigo-50/60 px-6 py-3">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Sparkles className="h-4 w-4 text-indigo-600" aria-hidden /> What happened</h2>
        <button type="button" onClick={onClose} aria-label="Close" title="Close" className="rounded p-1 text-gray-500 hover:bg-white hover:text-gray-900"><X className="h-4 w-4" /></button>
      </div>
      <div className="min-h-0 space-y-2 overflow-y-auto" aria-live="polite">
        {turns.map((t, i) => t.role === 'user'
          ? <p key={i} className="ml-auto w-fit max-w-[85%] rounded-lg bg-indigo-600 px-3 py-2 text-sm text-white">{t.content}</p>
          : (
            <div key={i} className="max-w-4xl rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-800">
              <SimpleMarkdown text={t.content} />
              {!!t.looked?.length && <p className="mt-2 flex items-center gap-1 text-xs text-gray-500"><Radio className="h-3 w-3 text-emerald-600" aria-hidden /> Also looked in Dagster+</p>}
              {!!t.read?.length && (
                <p className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-gray-500"><Code2 className="h-3 w-3" aria-hidden /> Read the code:
                  {t.read.map((f) => { const said = `${f.file.split('/').slice(-2).join('/')}${f.line ? `, line ${f.line}` : ''}`; return f.url ? <a key={f.file} href={f.url} title={f.file} target="_blank" rel="noreferrer" className="text-indigo-700 hover:underline">{said}</a> : <span key={f.file} title={f.file}>{said}</span>; })}
                </p>
              )}
              {t.note && i === 0 && <p className="mt-2 text-xs text-gray-600">{t.note.replace(/ \(Settings, GitHub\)/g, '')} <button type="button" onClick={() => openSettings('github')} className="text-indigo-700 underline">Open GitHub settings</button></p>}
            </div>
          ))}
        {failed && turns.length > 0 && !busy && <RunFix projectId={projectId} runId={runId} live={live} name={name} said={turns.filter((t) => t.role === 'assistant').map((t) => t.content).join('\n\n')} signIn={!!turns[0]?.note} />}
        {busy && <p role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {turns.length ? 'Looking into it…' : "Reading the run's log and its code…"}</p>}
        {problem && (
          <p role="alert" className="text-sm text-gray-800">{problem.text}{' '}
            <button type="button" onClick={() => (problem.needsAi ? openSettings() : void ask(problem.again))} className="text-indigo-700 underline">{problem.needsAi ? 'Open Settings' : 'Try again'}</button>
          </p>
        )}
        <div ref={end} />
      </div>
      {turns.length > 0 && (
        <form onSubmit={(e) => { e.preventDefault(); if (question.trim()) void ask(question.trim()); }} className="mt-2 flex max-w-4xl items-center gap-2">
          <input value={question} onChange={(e) => setQuestion(e.target.value)} aria-label="Ask about this run" placeholder="Ask about this run, such as: how do I fix it?" disabled={busy}
            className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-60" />
          <button type="submit" disabled={busy || !question.trim()} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"><Send className="h-3.5 w-3.5" aria-hidden /> Ask</button>
        </form>
      )}
    </section>
  );
}
