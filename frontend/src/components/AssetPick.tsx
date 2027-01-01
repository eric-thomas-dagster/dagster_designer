import { useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { readable } from '@/lib/agentFlow';

const LIMIT = 100;

/** One table or file, found by typing a part of its name. */
export function AssetPick({ assets, value, onChange, label = 'Table or file' }: {
  assets: Array<{ key: string; where?: string }>; value: string; onChange: (key: string) => void; label?: string;
}) {
  const [query, setQuery] = useState('');
  const found = useMemo(() => {
    const words = query.toLowerCase().split(/[\s_/]+/).filter(Boolean);
    return assets.filter((a) => { const t = `${a.key} ${a.where ?? ''}`.toLowerCase(); return words.every((w) => t.includes(w)); });
  }, [assets, query]);
  // What is picked stays in sight, also when it is far down the list.
  const shown = [...found.filter((a) => a.key === value), ...found.filter((a) => a.key !== value)].slice(0, LIMIT);
  return (
    <div>
      <div className="relative mb-2">
        <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" aria-hidden />
        <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label={`Search: ${label}`} placeholder={`Search ${assets.length} by name`}
          className="w-full rounded-md border border-gray-300 py-2 pl-8 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40" />
      </div>
      <div role="listbox" aria-label={label} className="max-h-64 overflow-auto rounded-md border border-gray-200">
        {!shown.length && <div className="p-3 text-xs text-gray-600">{assets.length ? `Nothing matches "${query}".` : 'Nothing in this project yet.'}</div>}
        {shown.map((a) => (
          <button key={a.key} type="button" role="option" aria-label={a.key} aria-selected={a.key === value} onClick={() => onChange(a.key)}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${a.key === value ? 'bg-primary/10 text-primary' : 'text-gray-900 hover:bg-gray-50'}`}>
            <span className="min-w-0 flex-1 truncate" title={a.key}>{a.key.split('/').map(readable).join(' / ')}</span>
            {a.where && <span className="max-w-[40%] flex-shrink-0 truncate text-xs text-gray-500">{a.where}</span>}
            {a.key === value && <Check className="h-4 w-4 flex-shrink-0" aria-hidden />}
          </button>
        ))}
        {found.length > LIMIT && <div className="px-3 py-2 text-xs text-gray-600">{found.length - LIMIT} more. Type a part of the name to find them.</div>}
      </div>
    </div>
  );
}
