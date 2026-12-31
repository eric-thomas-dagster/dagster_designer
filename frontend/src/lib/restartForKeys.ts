import { notify } from '@/components/Notifications';
import { dagsterUIApi, runsApi } from '../services/api';

/** Dagster reads the project's keys when it starts, so one that is already running doesn't know a new one. False: not now, because something is running, and starting again would end it. */
export async function restartForKeys(projectId: string): Promise<boolean> {
  const status = await dagsterUIApi.getStatus(projectId).catch(() => null);
  if (!status?.running) return true;
  try {
    const active = await runsApi.query(projectId, { limit: 1, statuses: ['STARTED', 'STARTING', 'QUEUED'] });
    if (active.runs.length) return false;
    await dagsterUIApi.stop(projectId);
  } catch { return false; }
  void dagsterUIApi.start(projectId).catch(() => notify.warning('Dagster didn’t start again. Open Dagster UI to start it, so messages can go out.'));
  return true;
}
