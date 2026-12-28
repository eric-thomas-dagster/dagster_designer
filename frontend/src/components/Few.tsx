/** The first of some labels on one line, and how many more there are. Pointing at it shows them all. */
export function Few({ all, show, mono }: { all: string[]; show: number; mono?: boolean }) {
  if (!all.length) return <span className="text-gray-400">—</span>;
  return (
    <span className="inline-flex max-w-full items-center gap-1 whitespace-nowrap" title={all.join('\n')}>
      {all.slice(0, show).map((t) => <span key={t} className={`max-w-[150px] truncate rounded px-1.5 py-0.5 text-[11px] ${mono ? 'bg-indigo-50 text-indigo-700' : 'bg-gray-100 text-gray-700'}`}>{t}</span>)}
      {all.length > show && <span className="text-[11px] text-gray-500">+{all.length - show}</span>}
    </span>
  );
}
