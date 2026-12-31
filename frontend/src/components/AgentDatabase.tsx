import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Database, Loader2 } from 'lucide-react';
import { connectionsApi } from '@/services/api';
import { connectTitle } from '@/lib/connectionTypes';
import { DATABASES, listsTables } from '@/lib/watchDatabase';
import { BackButton } from './BackButton';
import { AgentTablesDialog } from './AgentTablesDialog';
import { ConnectionForm } from './ConnectionForm';
import { ConnectionTypePicker } from './ConnectionTypePicker';

/** Lets an agent read tables: pick a database (or connect one), then tick its tables. */
export function AgentDatabase({ projectId, onBack, onByHand, onTables, onAdded }: {
  projectId: string;
  onBack: () => void;
  /** The form for a list of tables kept in files. */
  onByHand: () => void;
  onTables?: (connection: string) => void;
  onAdded: (tool: string) => void;
}) {
  const [connecting, setConnecting] = useState<{ id: string; name: string } | null>(null);
  const [connection, setConnection] = useState<string | null>(null);
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['connections', projectId, 'for-agents'], queryFn: () => connectionsApi.list(projectId), staleTime: 0 });
  const ready = (data?.connections ?? []).filter(listsTables);
  const others = <ConnectionTypePicker only={DATABASES} onPick={(c) => setConnecting({ id: c.id, name: c.name })} />;
  const go = (name: string) => (onTables ? onTables(name) : setConnection(name));

  if (connection) return <AgentTablesDialog projectId={projectId} connection={connection} onClose={() => { setConnection(null); refetch(); }} onSaved={onAdded} />;
  if (connecting) return <ConnectionForm projectId={projectId} componentId={connecting.id} title={connectTitle(connecting.name)} onClose={() => setConnecting(null)} onSaved={(name) => { setConnecting(null); go(name); }} />;
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onBack(); } }}>
      <div role="dialog" aria-modal="true" aria-label="Which database?" className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center gap-3 border-b border-gray-200 px-5 py-3">
          <BackButton title="Back to the list of tools" onClick={onBack} />
          <h2 className="text-base font-semibold text-gray-900">Which database?</h2>
        </div>
        <div className="overflow-y-auto px-5 py-4 text-sm text-gray-900">
          <p className="mb-3 text-gray-600">Next, you tick the tables an agent may read and say what is in them.</p>
          {isLoading && <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading your connections…</p>}
          {error && <p role="alert" className="text-red-700">Your connections couldn't be loaded. <button type="button" onClick={() => refetch()} className="underline">Try again</button></p>}
          {ready.length > 0 && (
            <ul className="mb-5 divide-y divide-gray-100 rounded-lg border border-gray-200">
              {ready.map((c) => (
                <li key={c.step}>
                  <button type="button" onClick={() => go(c.connection)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-primary/5">
                    <Database className="h-4 w-4 shrink-0 text-primary" />
                    <span className="min-w-0 flex-1 truncate font-medium">{c.connection} <span className="font-normal text-gray-500">{c.service}</span></span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-gray-400" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {!isLoading && (ready.length ? (
            <details>
              <summary className="cursor-pointer select-none text-gray-700 hover:text-gray-900">Connect another database</summary>
              <div className="mt-2">{others}</div>
            </details>
          ) : <><h3 className="mb-1 font-medium">Connect a database</h3>{others}</>)}
          <p className="mt-5 text-xs text-gray-500">
            Another kind of database, or tables that are already described in files or on GitHub? <button type="button" onClick={onByHand} className="text-primary underline">Set it up by hand</button>
          </p>
        </div>
      </div>
    </div>
  );
}
