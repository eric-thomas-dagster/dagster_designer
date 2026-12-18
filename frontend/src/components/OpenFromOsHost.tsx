import { useEffect } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { projectsApi } from '@/services/api';
import { isTauri, noteRecentProject, onOpenProjectPath } from '@/services/tauri';
import { openProjectFolder } from '@/lib/openFolder';

/**
 * Desktop app only, renders nothing:
 * - opens project folders the OS hands over (`designer .`, Open Recent in the menu bar / Dock / jump list / tray, a folder
 *   dropped on the Dock icon, the app launched with a folder argument);
 * - tells the shell which project was opened, for those Open Recent lists.
 */
export function OpenFromOsHost() {
  useEffect(() => {
    if (!isTauri) return;
    let off: (() => void) | undefined;
    let cancelled = false;
    // One at a time, in order: two folders arriving together shouldn't race to become the open project.
    let queue = Promise.resolve();
    onOpenProjectPath((path) => {
      queue = queue.then(() => openProjectFolder(path)).catch(() => {});
    }).then((unsubscribe) => {
      if (cancelled) unsubscribe();
      else off = unsubscribe;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const projectName = useProjectStore((s) => s.currentProject?.name ?? '');
  const isDagsterPlus = useProjectStore((s) => !!(s.currentProject as any)?.is_dagster_plus);
  useEffect(() => {
    if (!isTauri || !projectId || isDagsterPlus) return;
    let cancelled = false;
    projectsApi
      .folder(projectId)
      .then(({ path }) => {
        if (!cancelled) void noteRecentProject(path, projectName);
      })
      .catch(() => {}); // no folder on this machine: nothing to list
    return () => {
      cancelled = true;
    };
  }, [projectId, projectName, isDagsterPlus]);

  return null;
}
