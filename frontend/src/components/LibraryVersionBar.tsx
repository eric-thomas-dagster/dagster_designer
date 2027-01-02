import { useMemo, useState } from 'react';
import { ArrowUpCircle, Loader2, Sparkles, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { confirmDialog, notify } from './Notifications';
import {
  componentVersionNote,
  useLibraryVersion,
  useUpgradeLibrary,
  type LibraryVersionStatus,
} from '../lib/libraryVersion';
import { CloseOnEsc } from './CloseOnEsc';

/** Small badge on a catalog entry the project's installed library version can't provide. */
export function LibraryVersionBadge({ status, componentId }: { status?: LibraryVersionStatus | null; componentId: string }) {
  const note = componentVersionNote(status, componentId);
  if (!note) return null;
  return (
    <span
      title={note.explanation}
      className={`text-[10px] px-1.5 py-0.5 rounded flex-shrink-0 whitespace-nowrap ${
        note.kind === 'upgrade' ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-500'
      }`}
    >
      {note.label}
    </span>
  );
}

/** The longer explanation, for a component's detail view. */
export function LibraryVersionNotice({ status, componentId }: { status?: LibraryVersionStatus | null; componentId: string }) {
  const note = componentVersionNote(status, componentId);
  if (!note) return null;
  return (
    <div
      className={`rounded-md border px-3 py-2 text-sm ${
        note.kind === 'upgrade' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-700'
      }`}
    >
      {note.explanation}
    </div>
  );
}

interface NamedComponent {
  id: string;
  name: string;
}

interface LibraryVersionBarProps {
  /** Catalog entries, to show names instead of ids in "What's new". */
  components?: NamedComponent[];
  /** Open a component from the "What's new" list. */
  onSelectComponent?: (id: string) => void;
  compact?: boolean;
  className?: string;
}

/**
 * "Component library v0.10.240 · latest v0.10.248 [Upgrade] [What's new]" for the current project. Renders nothing
 * until the installed version is known; the latest/upgrade part is left out when PyPI couldn't be reached.
 */
export function LibraryVersionBar({ components, onSelectComponent, compact, className = '' }: LibraryVersionBarProps) {
  const { currentProject, loadProject } = useProjectStore();
  const projectId = currentProject?.id;
  const { data: status } = useLibraryVersion(projectId);
  const upgrade = useUpgradeLibrary(projectId);
  const [showWhatsNew, setShowWhatsNew] = useState(false);

  if (!status?.installed) return null;

  const newCount = status.releases.reduce((n, r) => n + r.added.length + r.changed.length, 0);

  const doUpgrade = async () => {
    const pinNote = status.pin?.startsWith('==')
      ? `\n\nThe project pins ${status.package}${status.pin}; the pin moves to v${status.latest}.`
      : status.pin
        ? `\n\nThe project's version constraint (${status.pin}) is replaced by >=${status.latest}.`
        : '';
    const ok = await confirmDialog(
      `Upgrade ${status.package} from v${status.installed} to v${status.latest}?${pinNote}\n\nIf this project doesn't load with the new version, the one you have now is put back.`,
      { title: 'Upgrade component library' },
    );
    if (!ok) return;
    try {
      const r = await upgrade.mutateAsync();
      notify.success(`Component library upgraded to v${r.installed ?? r.latest}.`);
      if (projectId) await loadProject(projectId);
    } catch (e) {
      const { message, details, undone } = e as Error & { details?: string | null; undone?: boolean };
      notify.problem(message, { title: undone ? 'The upgrade was undone' : 'Upgrade failed', details: details || undefined, kind: undone ? 'warning' : 'error' });
    }
  };

  return (
    <>
      <div
        className={`flex items-center gap-2 flex-wrap text-xs text-gray-600 ${compact ? '' : 'px-3 py-1.5 rounded-md bg-gray-50 border border-gray-200'} ${className}`}
        title={`${status.package} installed in this project`}
      >
        <span>
          Component library <span className="font-medium text-gray-900">v{status.installed}</span>
        </span>
        {status.latest && (
          status.upgrade_available ? (
            <span className="text-amber-700">· v{status.latest} available</span>
          ) : (
            <span className="text-gray-400">· up to date</span>
          )
        )}
        {status.upgrade_available && (
          <button
            onClick={doUpgrade}
            disabled={upgrade.isPending}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800 hover:bg-amber-200 disabled:opacity-60"
          >
            {upgrade.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowUpCircle className="w-3 h-3" />}
            {upgrade.isPending ? 'Upgrading…' : 'Upgrade'}
          </button>
        )}
        {status.releases.length > 0 && (
          <button
            onClick={() => setShowWhatsNew(true)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-gray-200 hover:bg-gray-100"
          >
            <Sparkles className="w-3 h-3 text-primary" />
            What's new{newCount ? ` (${newCount})` : ''}
          </button>
        )}
      </div>
      {showWhatsNew && (
        <WhatsNewDialog
          status={status}
          components={components}
          onClose={() => setShowWhatsNew(false)}
          onSelectComponent={onSelectComponent ? (id) => { setShowWhatsNew(false); onSelectComponent(id); } : undefined}
        />
      )}
    </>
  );
}

function WhatsNewDialog({
  status,
  components,
  onClose,
  onSelectComponent,
}: {
  status: LibraryVersionStatus;
  components?: NamedComponent[];
  onClose: () => void;
  onSelectComponent?: (id: string) => void;
}) {
  const names = useMemo(() => new Map((components || []).map((c) => [c.id, c.name])), [components]);
  const label = (id: string) => names.get(id) || id;

  const chip = (id: string, kind: 'added' | 'changed') => {
    const cls = `text-xs px-2 py-0.5 rounded-full border ${
      kind === 'added' ? 'border-green-200 bg-green-50 text-green-800' : 'border-blue-200 bg-blue-50 text-blue-800'
    }`;
    return onSelectComponent && names.has(id) ? (
      <button key={`${kind}-${id}`} onClick={() => onSelectComponent(id)} className={`${cls} hover:underline`}>
        {label(id)}
      </button>
    ) : (
      <span key={`${kind}-${id}`} className={cls}>{label(id)}</span>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50" onClick={onClose}>
      <CloseOnEsc onClose={onClose} />
      <div className="bg-white rounded-lg max-w-2xl w-full max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold">What's new in the component library</h2>
            <p className="text-sm text-gray-500">
              Releases after v{status.installed} (this project){status.latest ? `, up to v${status.latest}` : ''}.
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {status.releases.map((r) => (
            <div key={`${r.from_version}-${r.version}`}>
              <div className="flex items-baseline gap-2">
                <h3 className="font-semibold text-gray-900">
                  {r.combined ? `v${r.from_version} → v${r.version}` : `v${r.version}`}
                </h3>
                {r.combined && <span className="text-xs text-gray-500">{r.release_count} releases</span>}
                {r.date && <span className="text-xs text-gray-400">{r.date}</span>}
              </div>
              {r.added.length === 0 && r.changed.length === 0 ? (
                <p className="text-sm text-gray-400 mt-1">No component changes.</p>
              ) : (
                <div className="mt-1.5 space-y-1.5">
                  {r.added.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-gray-500 w-16">Added</span>
                      {r.added.map((id) => chip(id, 'added'))}
                    </div>
                  )}
                  {r.changed.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-gray-500 w-16">Changed</span>
                      {r.changed.map((id) => chip(id, 'changed'))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {!status.releases_complete && (
            <p className="text-xs text-gray-400">Some release details couldn't be loaded (offline or GitHub rate limit); the list may be incomplete.</p>
          )}
        </div>
      </div>
    </div>
  );
}
