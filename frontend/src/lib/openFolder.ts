import { useProjectStore } from '@/hooks/useProject';
import { hasUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { projectsApi } from '@/services/api';
import { confirmDialog, notify } from '@/components/Notifications';
import { importErrorMessage } from './dropImport';

/**
 * Opens the project that lives in `path`, a folder the OS handed to the desktop app (`designer .`, Open Recent, a folder
 * dropped on the Dock icon, a `dagster-designer://open?path=` link).
 *
 * Designer keeps projects in its own projects folder, so the backend says which project the folder is: one of Designer's own
 * (open it), one imported earlier (open Designer's copy, and say so), or a Dagster project Designer doesn't have yet (offer to
 * import a copy, asking first). Anything else gets a readable message.
 */
export async function openProjectFolder(path: string): Promise<void> {
  let target: Awaited<ReturnType<typeof projectsApi.resolveFolder>>;
  try {
    target = await projectsApi.resolveFolder(path);
  } catch (e) {
    const detail = (e as any)?.response?.data?.detail;
    notify.error(typeof detail === 'string' && detail.trim() ? detail : `Couldn't open ${path}.`);
    return;
  }

  const store = useProjectStore.getState();
  if (target.project_id && store.currentProject?.id === target.project_id) return; // already open

  if (hasUnsavedChanges()) {
    const go = await confirmDialog(`Open "${target.name}"? You have unsaved changes in the current project that will be lost.`, {
      title: 'Unsaved changes',
      destructive: true,
    });
    if (!go) return;
  }

  try {
    if (target.status === 'importable') {
      const go = await confirmDialog(
        `${target.path} isn't in Dagster Designer yet. Import it? Designer works on its own copy in your projects folder; the original folder is left as it is.`,
        { title: `Import "${target.name}"?` },
      );
      if (!go) return;
      await store.importProject(target.path);
      notify.success(`Imported "${target.name}".`);
      return;
    }
    await store.loadProject(target.project_id!, { open: true });
    if (target.status === 'imported') {
      notify.info(`Opened "${target.name}", Designer's copy of ${target.path} (imported earlier). Edits here don't change the original folder.`, {
        durationMs: 8000,
      });
    }
  } catch (e) {
    notify.error(importErrorMessage(e));
  }
}
