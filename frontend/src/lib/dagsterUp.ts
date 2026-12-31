import { useProjectStore } from '@/hooks/useProject';
import { dagsterUIApi } from '@/services/api';

const opened = new Set<string>();
const starting = new Map<string, Promise<boolean>>();
const failedAt = new Map<string, number>();
const TRY_AGAIN_MS = 60_000;

async function start(projectId: string): Promise<boolean> {
  // It can take a minute, and another project may be on screen by then.
  const say = (now: Partial<ReturnType<typeof useProjectStore.getState>>) => { if (useProjectStore.getState().currentProject?.id === projectId) useProjectStore.setState(now); };
  try {
    if ((await dagsterUIApi.getStatus(projectId)).running) return true;
    say({ devServerStartStatus: 'starting', devServerStartError: null });
    try {
      await dagsterUIApi.start(projectId);
    } catch (startErr: any) {
      // 409 = another request (e.g. the Runs page) is already starting it. That's not a failure: wait for that
      // start to finish instead of showing "did not start" while it's still on its way up.
      if (startErr?.response?.status !== 409) throw startErr;
      let up = false;
      for (let i = 0; i < 90 && !up; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        up = !!(await dagsterUIApi.getStatus(projectId).catch(() => null))?.running;
      }
      if (!up) throw startErr;
    }
    say({ devServerStartStatus: 'success' });
    // Auto-dismiss like the other success messages in the strip.
    setTimeout(() => {
      if (useProjectStore.getState().devServerStartStatus === 'success') useProjectStore.setState({ devServerStartStatus: 'idle' });
    }, 3000);
    return true;
  } catch (e: any) {
    failedAt.set(projectId, Date.now());
    const detail = e?.response?.data?.detail;
    const message = typeof detail === 'string' ? detail : detail?.message || detail?.error || e?.message;
    say({ devServerStartStatus: 'error', devServerStartError: message || 'Failed to auto-start dg dev.' });
    return false;
  }
}

/** Start Dagster for a project that was just opened, and say so in the strip at the bottom. True: it is running. */
export function startDagster(projectId: string): Promise<boolean> {
  opened.add(projectId);
  const now = starting.get(projectId);
  if (now) return now;
  const run = start(projectId).finally(() => starting.delete(projectId));
  starting.set(projectId, run);
  return run;
}

/** Designer has started it for this project, or tried to, and isn't busy with that now. Before that, "off" only means "not yet". */
export const startedBefore = (projectId: string) => opened.has(projectId) && !starting.has(projectId);

/** Something needs Dagster and it may have stopped since the project was opened: a page then waited for it forever, and an approved
 *  agent never carried on. Not before the project's own start (it waits for installs), nor over and over when it can't start. */
export async function needDagster(projectId: string): Promise<boolean> {
  if (!opened.has(projectId) || Date.now() - (failedAt.get(projectId) ?? 0) < TRY_AGAIN_MS) return false;
  return startDagster(projectId);
}
