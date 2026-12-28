import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, Loader2 } from 'lucide-react';
import { resultsApi } from '@/services/api';
import { readAnswer, type AgentAnswer } from '@/lib/agentAnswer';
import { ASSETS_RAN_EVENT } from '@/lib/runResult';
import { SimpleMarkdown } from './SimpleMarkdown';

/** What an agent's step said the last time it ran. Read from what it saved, so looking never asks the model again. */
export function AgentAnswerView({ projectId, assetKey, empty }: {
  projectId: string;
  assetKey: string;
  /** Shown when it has never run. */
  empty: React.ReactNode;
}) {
  const { data, isLoading, refetch } = useQuery({
    queryKey: ['agent-answer', projectId, assetKey],
    queryFn: () => resultsApi.asset(projectId, assetKey, 1),
    staleTime: 5_000,
  });
  useEffect(() => {
    const onRan = (e: Event) => {
      const keys: string[] = (e as CustomEvent).detail?.assetKeys ?? [];
      if (keys.length === 0 || keys.includes(assetKey)) void refetch();
    };
    window.addEventListener(ASSETS_RAN_EVENT, onRan);
    return () => window.removeEventListener(ASSETS_RAN_EVENT, onRan);
  }, [assetKey, refetch]);

  if (isLoading) {
    return <div className="flex items-center justify-center gap-2 py-8 text-xs text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Getting the answer…</div>;
  }
  if (typeof data?.text !== 'string') return <>{empty}</>;
  return <AnswerText text={data.text} />;
}

/** What a step returned when that isn't a table. */
export const ReturnedValue = ({ value }: { value: unknown }) => <AnswerText text={typeof value === 'string' ? value : JSON.stringify(value)} />;

/** What a step wrote, laid out to read. */
export function AnswerText({ text, cut }: { text: string; /** There was more than is shown. */ cut?: boolean }) {
  const [copied, setCopied] = useState(false);
  const answer = readAnswer(text, cut);
  return (
    <div className="mx-auto max-w-3xl p-4">
      <div className="mb-2 flex items-center gap-2 text-[11px] text-gray-500">
        {answer.kind === 'items' && <span>{answer.items.length} {answer.items.length === 1 ? 'item' : 'items'}</span>}
        <button
          type="button"
          onClick={() => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}
          className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-gray-100"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {text.trim() ? <Answer answer={answer} /> : <p className="text-xs text-gray-600">It ran, but the model wrote nothing back. Try clearer instructions or another model.</p>}
      {cut && <p className="mt-2 text-xs text-gray-500">This is only the start of it.</p>}
    </div>
  );
}

export function Answer({ answer }: { answer: AgentAnswer }) {
  if (answer.kind === 'text') return <SimpleMarkdown text={answer.text} />;
  if (answer.kind === 'document') {
    return (
      <div className="space-y-3 text-sm text-gray-800">
        {answer.title && <h4 className="text-sm font-semibold text-gray-900">{answer.title}</h4>}
        {answer.lead && <SimpleMarkdown text={answer.lead} />}
        {answer.figures.length > 0 && (
          <dl className="flex flex-wrap gap-2">
            {answer.figures.map((f, i) => <div key={i} className="rounded-md border border-gray-200 bg-white px-3 py-1.5"><dd className="text-base font-semibold text-gray-900">{f.value}</dd><dt className="text-[11px] text-gray-500">{f.name}</dt></div>)}
          </dl>
        )}
        {answer.details.length > 0 && <Answer answer={{ kind: 'details', details: answer.details }} />}
        {answer.sections.map((s, i) => <section key={i}>{s.heading && <h5 className="mb-1 text-xs font-semibold text-gray-900">{s.heading}</h5>}<SimpleMarkdown text={s.text} /></section>)}
      </div>
    );
  }
  if (answer.kind === 'details') {
    return (
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
        {answer.details.map((d) => (
          <div key={d.name} className="contents">
            <dt className="text-gray-500">{d.name}</dt>
            <dd className="text-gray-900 whitespace-pre-wrap">{d.value || <span className="text-gray-500">Not found</span>}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <ul className="divide-y divide-gray-200">
      {answer.items.map((it, i) => (
        <li key={i} className="py-3 first:pt-0">
          <div className="mb-1 flex items-start gap-2 text-xs">
            <span className="min-w-0 flex-1 font-medium text-gray-900">{it.about}</span>
            {it.failed && <span className="flex-shrink-0 text-red-700">Didn’t work</span>}
            {it.tag && <span className="flex-shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-700">{it.tag}</span>}
          </div>
          <Answer answer={it.answer} />
        </li>
      ))}
    </ul>
  );
}
