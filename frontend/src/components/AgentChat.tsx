import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Download, Loader2, MessageCircle, Send, Square, X } from 'lucide-react';
import { readAnswer } from '@/lib/agentAnswer';
import { earlierChat, rememberChat, withBefore, type Said, type Talk } from '@/lib/agentChat';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type TryFile } from '@/services/api';
import { Answer } from './AgentAnswerView';

const why = (e: any) => friendlyError(String(e?.response?.data?.detail ?? e?.message ?? e)).summary;
const LINK = 'text-xs text-primary hover:underline';

/** A conversation with an agent, next to the page it was opened from. It is kept in this browser until it's started over. */
export function AgentChat({ projectId, agent, name, talk, about, under, onClose }: {
  projectId: string;
  /** What the conversation is kept under. */
  agent: string;
  name: string;
  /** Where its answers come from. */
  talk: Talk;
  /** What asking it does, in a sentence. */
  about: string;
  /** Shown below an answer. `asked`: what the agent was given for it. */
  under?: (answer: Said, asked: string) => ReactNode;
  onClose: () => void;
}) {
  const [said, setSaid] = useState(() => earlierChat(projectId, agent));
  const [text, setText] = useState('');
  const waiting = said.find((m) => m.waiting);
  const change = (next: (now: Said[]) => Said[]) => setSaid((now) => { const all = next(now); rememberChat(projectId, agent, all.filter((m) => !m.waiting || m.id)); return all; });
  const answer = (id: string | undefined, a: Omit<Said, 'who'>) => change((now) => now.map((m) => (m.waiting && m.id === id ? { who: 'agent', ...a } : m)));
  const { data, error } = useQuery({
    queryKey: ['agent-chat', waiting?.id], queryFn: () => talk.look(waiting!.id!), enabled: !!waiting?.id, retry: 2, gcTime: 0,
    refetchInterval: (q) => (q.state.data?.answer || q.state.error ? false : talk.every),
  });
  useEffect(() => {
    if (!waiting?.id) return;
    if (data?.answer?.id === waiting.id) answer(waiting.id, data.answer);
    else if (error) answer(waiting.id, { text: '', problem: `${why(error)} Ask it again.` });
  }, [data, error, waiting?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const ask = async (question: string) => {
    const before = said;
    setText('');
    change((now) => [...now, { who: 'you', text: question }, { who: 'agent', text: '', waiting: true }]);
    try {
      const id = await talk.ask(withBefore(before, question));
      change((now) => now.map((m) => (m.waiting ? { ...m, id } : m)));
    } catch (e) { answer(undefined, { text: '', problem: why(e) }); }
  };
  const send = () => { if (text.trim() && !waiting) void ask(text.trim()); };

  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [said]);
  useEffect(() => { box.current?.focus(); }, []);
  const askedFor = (i: number) => withBefore(said.slice(0, i - 1), said[i - 1]?.text ?? '');

  return createPortal(
    <aside role="dialog" aria-label={`Chat with ${name}`} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
      className="fixed inset-y-0 right-0 z-[60] flex w-[480px] max-w-[95vw] flex-col border-l border-gray-200 bg-white shadow-2xl">
      <header className="flex items-center gap-2 border-b border-gray-200 px-4 py-3">
        <MessageCircle className="h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-900">{name}</h2>
        {said.length > 0 && !waiting && <button type="button" onClick={() => { change(() => []); box.current?.focus(); }} className={LINK}>Start over</button>}
        <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
      </header>
      <div role="log" aria-label="Conversation" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {!said.length && <p className="pt-10 text-center text-sm text-gray-600">Ask it something.<br /><span className="text-xs text-gray-500">{about}</span></p>}
        {said.map((m, i) => (m.who === 'you'
          ? <p key={i} className="ml-10 w-fit whitespace-pre-wrap break-words rounded-lg bg-violet-50 px-3 py-2 text-sm text-gray-900 [margin-left:auto] max-w-[85%]">{m.text}</p>
          : m.waiting
            ? <p key={i} role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin text-violet-600" aria-hidden /> {data?.doing ?? 'Getting ready…'}
                {talk.stop && m.id && <button type="button" onClick={() => void talk.stop!(m.id!).catch(() => undefined)} className={`ml-1 inline-flex items-center gap-1 ${LINK}`}><Square className="h-3 w-3" /> Stop</button>}</p>
            : (
              <div key={i} className="space-y-2">
                {m.text && <div className="[&_li]:text-sm [&_p]:text-sm"><Answer answer={readAnswer(m.text, m.cut)} /></div>}
                {m.cut && <p className="text-xs text-gray-500">This is only the start of it.</p>}
                {m.files && <Files id={m.id!} files={m.files} />}
                {m.problem && <p role="alert" className="break-words text-sm text-red-700">{m.problem}{i === said.length - 1 && said[i - 1] && <> <button type="button" onClick={() => { const q = said[i - 1].text; change((now) => now.slice(0, i - 1)); setText(q); box.current?.focus(); }} className={LINK}>Change the question</button></>}</p>}
                {!m.problem && (m.did || under) && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">{m.did && <span>{m.did}</span>}{under?.(m, askedFor(i))}</div>}
              </div>
            )))}
        <div ref={end} />
      </div>
      <form onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); send(); }} className="flex items-end gap-2 border-t border-gray-200 p-3">
        <textarea ref={box} rows={2} value={text} onChange={(e) => setText(e.target.value)} aria-label={`Message to ${name}`} placeholder="Type a message"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
          className="min-w-0 flex-1 resize-none rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        <button type="submit" disabled={!text.trim() || !!waiting} aria-label="Send" className="rounded-md bg-primary p-2.5 text-primary-foreground hover:bg-accent disabled:opacity-50"><Send className="h-4 w-4" /></button>
      </form>
      {said.length > 0 && <p className="px-3 pb-2 text-[11px] text-gray-500">{about}</p>}
    </aside>,
    document.body,
  );
}

function Files({ id, files }: { id: string; files: TryFile[] }) {
  return <ul aria-label="Files it made" className="space-y-2">{files.map((f) => <li key={f.id}><Made id={id} file={f} /></li>)}</ul>;
}

/** A chart is shown; anything else is there to save. They go when Designer is closed, unlike what was said. */
function Made({ id, file }: { id: string; file: TryFile }) {
  const [gone, setGone] = useState(false);
  const at = agentsApi.tryFile(id, file.id);
  if (gone) return <p className="text-xs text-gray-500">{file.name} isn’t kept any more. Ask for it again.</p>;
  if (file.type.startsWith('image/')) return <a href={at} target="_blank" rel="noreferrer" title="Open it larger"><img src={at} alt={file.name} onError={() => setGone(true)} className="max-h-80 rounded-md border border-gray-200 bg-white" /></a>;
  return <a href={at} download={file.name} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50"><Download className="h-3.5 w-3.5" /> {file.name}</a>;
}
