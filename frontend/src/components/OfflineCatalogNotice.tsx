import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { API_BASE } from '../services/api';

/** GET /templates/catalog-status: where the catalog is coming from right now. */
export interface CatalogStatus {
  /** "live" = GitHub main; "bundled" = the snapshot shipped with the desktop app (GitHub unreachable); null = not loaded yet. */
  source: 'live' | 'bundled' | null;
  offline: boolean;
  bundled: {
    library_version?: string;
    catalog_date?: string;
    components?: number;
    create_dagster_version?: string;
    built_at?: string;
  } | null;
}

export function useCatalogStatus() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['catalog-status'],
    queryFn: async (): Promise<CatalogStatus> => {
      const res = await fetch(`${API_BASE}/templates/catalog-status`);
      if (!res.ok) throw new Error('catalog status unavailable');
      return res.json();
    },
    // Offline, check every 30s so the live catalog comes back on its own once the network does.
    refetchInterval: (q) => (isOffline(q.state.data) ? 30_000 : 120_000),
    staleTime: 15_000,
  });
  // The network is back but the palette still holds the bundled catalog: reload it from GitHub.
  const data = query.data;
  const reload = !!data && !data.offline && data.source === 'bundled';
  const lastReload = useRef(0);
  useEffect(() => {
    if (reload && Date.now() - lastReload.current > 25_000) {
      lastReload.current = Date.now();
      // Ask again once the reload lands, so the notice clears as soon as the live catalog is in.
      queryClient
        .invalidateQueries({ queryKey: ['community-templates-manifest'] })
        .then(() => queryClient.invalidateQueries({ queryKey: ['catalog-status'] }));
    }
  }, [reload, data, queryClient]);
  return query;
}

/** Working from what shipped with the app: the package index can't be reached, or the catalog came from the snapshot. */
export function isOffline(s?: CatalogStatus | null): boolean {
  return !!s && (s.offline || s.source === 'bundled');
}

export function formatCatalogDate(date?: string): string {
  if (!date) return 'when this version was built';
  const d = new Date(`${date.slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Says so when the app is working from what shipped with it because GitHub / the package index can't be reached:
 * "Offline: using bundled catalog from <date>". Renders nothing while online and outside the desktop app.
 * `variant="project"` is the New Project dialog's wording (packages come from the app too).
 */
export function OfflineCatalogNotice({ className = '', variant = 'catalog' }: { className?: string; variant?: 'catalog' | 'project' }) {
  const { data } = useCatalogStatus();
  // Projects only depend on the package index; the catalog notice also covers GitHub alone being unreachable.
  if (!data?.bundled || !(variant === 'project' ? data.offline : isOffline(data))) return null;
  const b = data.bundled;
  const lib = b.library_version ? `Eric's component library ${b.library_version}` : "Eric's component library";
  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900 ${className}`}
      title="GitHub or the package index can't be reached. Designer goes back to the live catalog by itself once they can."
    >
      <WifiOff className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
      <span>
        {variant === 'project' ? (
          <>
            <strong>Offline</strong>: the project will be created from the packages bundled with the app (dagster{' '}
            {b.create_dagster_version}, {lib}).
          </>
        ) : (
          <>
            <strong>Offline</strong>: using bundled catalog from {formatCatalogDate(b.catalog_date)} ({lib}).
          </>
        )}
      </span>
    </div>
  );
}
