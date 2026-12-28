import { useMemo, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { OTHER_GROUPS, type OtherStart } from '@/lib/pipelines';

/** The library's other triggers, by what they wait for: a message, a file somewhere online, a table, another tool. */
export function OtherStartPicker({ kinds, failed, onPick }: { kinds: OtherStart[]; failed: boolean; onPick: (kind: OtherStart) => void }) {
  const [query, setQuery] = useState('');
  const found = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return kinds.filter((k) => words.every((w) => k.find.includes(w)));
  }, [kinds, query]);
  return (
    <div className="rounded-md border border-gray-200">
      <div className="flex items-center gap-2 border-b border-gray-200 px-3 py-2">
        <Search className="h-4 w-4 text-gray-400" aria-hidden />
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search what can start it" placeholder="Search, such as Kafka, S3, Stripe or email" className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
      </div>
      <div className="max-h-72 overflow-y-auto p-2">
        {!kinds.length && (failed ? <p className="p-2 text-sm text-gray-600">The list couldn't be loaded. Check your internet connection, then open this again.</p>
          : <p className="flex items-center gap-2 p-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading the list…</p>)}
        {kinds.length > 0 && !found.length && <p className="p-2 text-sm text-gray-500">Nothing matches "{query}".</p>}
        {OTHER_GROUPS.map((group) => {
          const rows = found.filter((k) => k.group === group);
          return rows.length > 0 && (
            <div key={group} role="group" aria-label={group} className="mb-2">
              <p className="px-2 py-1 text-xs font-medium text-gray-500">{group}</p>
              {rows.map((k) => (
                <button key={k.component_id} type="button" onClick={() => onPick(k)} title={k.about} className="block w-full rounded px-2 py-1.5 text-left text-sm text-gray-900 hover:bg-gray-100">{k.title}</button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
