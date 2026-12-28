import { ExternalLink } from 'lucide-react';

/** The lines a change takes out and puts in, with a link to the file. */
export function ChangedLines({ plan }: { plan: { difference: string; url: string; repository: string } }) {
  return (
    <>
      <pre className="max-h-60 overflow-auto rounded border border-gray-200 bg-gray-50 py-1 font-mono text-[11px] leading-relaxed">{plan.difference.split('\n').map((l, i) => <span key={i} className={`block px-3 ${l[0] === '+' ? 'bg-emerald-50 text-emerald-900' : l[0] === '-' ? 'bg-red-50 text-red-900' : l.startsWith('@@') ? 'text-gray-400' : 'text-gray-700'}`}>{l || ' '}</span>)}</pre>
      <a href={plan.url} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-xs text-primary hover:underline">Its file in {plan.repository} <ExternalLink className="h-3 w-3" /></a>
    </>
  );
}
