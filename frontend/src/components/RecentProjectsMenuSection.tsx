import { useEffect, useState } from 'react';
import { Clock, Terminal } from 'lucide-react';
import { clearRecentProjects, getRecentProjects, installCliCommand, isTauri, openRecentProject, type RecentProject } from '@/services/tauri';
import { notify } from './Notifications';

/**
 * The desktop app's Open Recent list and "Install 'designer' command" inside the page's Project menu. Windows and Linux have no
 * menu bar, so this is where they find them (macOS also has them in the menu bar and Dock). Renders nothing in a browser.
 */
export function RecentProjectsMenuSection({ onDone }: { onDone: () => void }) {
  const [recent, setRecent] = useState<RecentProject[]>([]);

  useEffect(() => {
    if (isTauri) getRecentProjects().then(setRecent);
  }, []);

  if (!isTauri) return null;
  const item = 'w-full flex items-center space-x-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50';
  return (
    <>
      <div className="border-t border-gray-200 my-1" />
      <div className="px-4 pt-1 pb-0.5 text-[11px] font-medium uppercase tracking-wide text-gray-400">Open Recent</div>
      {recent.length === 0 ? (
        <div className="px-4 py-1.5 text-sm text-gray-400">No recent projects</div>
      ) : (
        <>
          {recent.map((p) => (
            <button
              key={p.path}
              title={p.path}
              className={item}
              onClick={() => {
                onDone();
                openRecentProject(p.path).catch((e) => notify.error(String(e)));
              }}
            >
              <Clock className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{p.name}</span>
            </button>
          ))}
          <button
            className="w-full px-4 py-1.5 text-left text-xs text-gray-500 hover:bg-gray-50"
            onClick={() => {
              void clearRecentProjects();
              setRecent([]);
            }}
          >
            Clear Recent
          </button>
        </>
      )}
      <div className="border-t border-gray-200 my-1" />
      <button
        className={item}
        onClick={() => {
          onDone();
          installCliCommand().catch((e) => notify.error(String(e)));
        }}
      >
        <Terminal className="w-4 h-4" />
        <span>Install 'designer' command…</span>
      </button>
    </>
  );
}
