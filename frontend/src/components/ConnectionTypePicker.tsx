import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { current } from '@/lib/ingestionCatalog';
import { communityTemplatesApi, connectionsApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { componentVersionNote, useLibraryVersion } from '@/lib/libraryVersion';
import { connectionName, pickConnectionTypes, withServices, type ConnectionType } from '@/lib/connectionTypes';

/** Pick which app or database to connect: the popular ones first, all of them by search or "Show all". */
export function ConnectionTypePicker({ onPick, only }: { onPick: (type: ConnectionType) => void; /** Offer just these. */ only?: string[] }) {
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const projectId = useProjectStore((s) => s.currentProject?.id);
  const { data: version } = useLibraryVersion(projectId);
  const { data: manifest } = useQuery({
    queryKey: ['community-templates-manifest'],
    queryFn: () => communityTemplatesApi.manifest(),
    staleTime: 5 * 60 * 1000,
  });
  // The services a general login can be for: its own form lists them.
  const { data: general } = useQuery({
    queryKey: ['general-login-services', projectId],
    queryFn: () => connectionsApi.form(projectId!, 'service_login_resource'),
    enabled: !!projectId && !only,
    staleTime: 30 * 60 * 1000,
  });
  const services = (general?.fields.find((f) => f.name === 'service')?.options ?? []).map(String);
  const every = withServices((only ? manifest?.components ?? [] : current(manifest?.components)).filter((c) => c.category === 'resource' && c.id !== 'mcp_server_resource' && (!only || only.includes(c.id))), only ? [] : services);
  const types = pickConnectionTypes(every, search, all || !!only);
  return (
    <div>
      {(!only || only.length > 6) && <input
        type="search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={every.length ? `Search all ${every.length} apps and databases` : 'Search apps and databases'}
        aria-label="Search apps and databases"
        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
      />}
      {!only && !search.trim() && every.length > 0 && (
        <div className="mt-3 flex items-center justify-between text-xs text-gray-500">
          <span>{all ? 'All apps and databases' : 'Popular'}</span>
          <button type="button" onClick={() => setAll((a) => !a)} className="text-primary hover:underline">{all ? 'Show popular' : `Show all ${every.length}`}</button>
        </div>
      )}
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
        {types.map((c) => (
          <button
            key={`${c.id} ${c.service ?? ''}`}
            type="button"
            onClick={() => onPick(c)}
            title={c.description}
            className="flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-left text-sm text-gray-900 hover:border-primary/50 hover:bg-primary/5"
          >
            <Plus className="h-3.5 w-3.5 shrink-0 text-gray-400" />
            <span className="truncate">{connectionName(c.name)}</span>
            {componentVersionNote(version, c.id)?.kind === 'unreleased' && <span className="ml-auto shrink-0 text-xs text-gray-500">Next update</span>}
          </button>
        ))}
      </div>
      {manifest && types.length === 0 && <p className="mt-3 text-sm text-gray-500">Nothing matches that. Try the app's or database's name.</p>}
    </div>
  );
}
