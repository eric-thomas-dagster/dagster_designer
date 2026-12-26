import { useEffect } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { useUnsavedChangesStore } from '@/hooks/useUnsavedChanges';
import { API_BASE, projectsApi } from '@/services/api';
import {
  affectsDefinitions,
  describeSync,
  FILES_CHANGED_EVENT,
  mergeChanges,
  PROJECT_SYNCED_EVENT,
  reconnectDelayMs,
  type FileChange,
  type FilesChangedDetail,
  type ProjectSyncedDetail,
} from '@/lib/liveRefresh';
import { AGENT_EVENT } from './AgentWatch';
import { notify } from './Notifications';

/** Quiet period after the last change before refreshing, so a burst of edits (an agent writing several files, a checkout)
 *  becomes one refresh. The backend already debounces each batch; this joins batches. */
const SETTLE_MS = 1500;
/** How long the canvas may stay unsaved before a change on disk is reported as held back (see apply()). */
const UNSAVED_WARN_AFTER_MS = 60_000;

/**
 * Live refresh: when files in the open project change outside Designer (Claude Code, an editor, `git pull`), refresh the
 * component list, the graph and open files, without throwing away unsaved work.
 *
 * - The backend streams change batches (GET /projects/{id}/watch); Designer's own writes are already filtered out there.
 * - Each batch goes out as a window event, so the Code tab reloads files it has open (or warns when they have unsaved edits)
 *   and an open component form can offer to reload.
 * - Then, unless the canvas has unsaved edits, the component list is synced from disk, the project reloaded, and (when code
 *   or YAML changed) its assets re-read. With unsaved canvas edits nothing is overwritten: the changes wait, with a warning
 *   offering to take the disk's version instead.
 *
 * Works in the plain web app as well as the desktop app. Renders nothing.
 */
export function LiveRefreshHost() {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const isDagsterPlus = useProjectStore((s) => !!(s.currentProject as any)?.is_dagster_plus);

  useEffect(() => {
    if (!projectId || isDagsterPlus || typeof EventSource === 'undefined') return;
    let source: EventSource | null = null;
    let closed = false;
    let gaveUp = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let pending: FileChange[] = [];
    let held: FileChange[] = []; // waiting for unsaved canvas edits to be saved or discarded
    let warnedAboutHeld = false;
    let running = false;
    let dirtySince: number | null = null;

    const graphDirty = () => useUnsavedChangesStore.getState().dirtyKeys.has('graph');
    const stillCurrent = () => !closed && useProjectStore.getState().currentProject?.id === projectId;

    const schedule = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(apply, SETTLE_MS);
    };

    const takeDiskVersion = () => {
      useUnsavedChangesStore.getState().setDirty('graph', false);
      pending = mergeChanges(held, pending);
      held = [];
      warnedAboutHeld = false;
      void apply();
    };

    async function apply() {
      if (!stillCurrent()) return;
      if (running) return schedule();
      if (pending.length === 0 && held.length === 0) return;
      if (graphDirty()) {
        // 'graph' is dirty only while the canvas auto-save (1.5s debounce) is pending -- a layout pass or any edit
        // starts it. Wait it out and retry, instead of warning about "unsaved changes" the user never made and then
        // never applying what changed on disk. Warn only when it stays unsaved (e.g. the save keeps failing). 60s,
        // not 10s: while a run or an asset rebuild keeps the backend busy, an ordinary auto-save can take longer than
        // 10s, and the warning then fired at people who had changed nothing.
        if (dirtySince === null) dirtySince = Date.now();
        if (Date.now() - dirtySince < UNSAVED_WARN_AFTER_MS) return schedule();
        held = mergeChanges(held, pending);
        pending = [];
        if (!warnedAboutHeld) {
          warnedAboutHeld = true;
          notify.info(
            'Files in this project changed outside Designer while you have unsaved changes on the canvas, so it was not refreshed. ' +
              'Saving keeps your version; "Use disk version" drops your unsaved changes and loads theirs.',
            { durationMs: 15_000, action: { label: 'Use disk version', onClick: takeDiskVersion } },
          );
        }
        // Keep checking: once the canvas is saved, apply what was held.
        return schedule();
      }
      dirtySince = null;
      if (held.length > 0) { pending = mergeChanges(held, pending); held = []; warnedAboutHeld = false; }
      const batch = pending;
      pending = [];
      running = true;
      try {
        const summary = await projectsApi.syncFromDisk(projectId!, batch);
        if (!stillCurrent()) return;
        window.dispatchEvent(new CustomEvent<ProjectSyncedDetail>(PROJECT_SYNCED_EVENT, { detail: { projectId: projectId!, ...summary } }));
        if (affectsDefinitions(batch)) {
          await projectsApi.regenerateAssets(projectId!, false);
        }
        if (!stillCurrent() || graphDirty()) return; // the user started editing meanwhile: keep their canvas
        await useProjectStore.getState().loadProject(projectId!, { silent: true });
        const message = describeSync(summary);
        if (message) notify.info(message);
      } catch (e) {
        console.warn('Live refresh failed:', e);
      } finally {
        running = false;
        if (pending.length) schedule();
      }
    }

    const connect = () => {
      if (closed) return;
      source = new EventSource(`${API_BASE}/projects/${projectId}/watch`);
      source.addEventListener('ready', () => {
        attempt = 0;
      });
      source.addEventListener('changes', (event) => {
        let changes: FileChange[] = [];
        try {
          changes = JSON.parse((event as MessageEvent).data).changes ?? [];
        } catch {
          return;
        }
        if (!changes.length) return;
        window.dispatchEvent(new CustomEvent<FilesChangedDetail>(FILES_CHANGED_EVENT, { detail: { projectId: projectId!, changes } }));
        pending = mergeChanges(pending, changes);
        schedule();
      });
      source.addEventListener('agent', (event) => {
        try {
          window.dispatchEvent(new CustomEvent(AGENT_EVENT, { detail: { projectId, ...JSON.parse((event as MessageEvent).data) } }));
        } catch { /* not one of ours */ }
      });
      // The folder can't be watched (e.g. the OS is out of watches): refreshing on window focus still applies.
      source.addEventListener('unavailable', () => {
        gaveUp = true;
        source?.close();
      });
      source.onerror = () => {
        source?.close();
        if (closed || gaveUp) return;
        retryTimer = setTimeout(connect, reconnectDelayMs(attempt++));
      };
    };
    connect();

    // Saving (or discarding) the canvas edits lets held changes through.
    const unsubscribe = useUnsavedChangesStore.subscribe((state) => {
      if (held.length && !state.dirtyKeys.has('graph')) {
        pending = mergeChanges(held, pending);
        held = [];
        warnedAboutHeld = false;
        schedule();
      }
    });

    return () => {
      closed = true;
      source?.close();
      clearTimeout(retryTimer);
      clearTimeout(settleTimer);
      unsubscribe();
    };
  }, [projectId, isDagsterPlus]);

  return null;
}
