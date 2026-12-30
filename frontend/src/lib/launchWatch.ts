import { notify } from '@/components/Notifications';
import { pipelinesApi } from '@/services/api';
import { materializeFailure } from './materializeError';

const EVERY_MS = 2000;

/** Says so when a run that was started in the background never got going. One that did start tells how it went itself. */
export async function watchLaunch(projectId: string, launchId: string | null | undefined, name: string, every = EVERY_MS): Promise<void> {
  for (let missed = 0; launchId && missed < 5; ) {
    await new Promise((r) => setTimeout(r, every));
    try {
      const l = await pipelinesApi.launched(projectId, launchId);
      missed = 0;
      if (l.state === 'running') continue;
      if (l.state === 'failed' && !l.started) {
        const { excerpt, details } = materializeFailure(l);
        notify.problem(excerpt, { title: `${name} didn't start`, details });
      }
      return;
    } catch { missed++; }
  }
}
