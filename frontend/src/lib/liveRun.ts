import { confirmDialog, notify } from '@/components/Notifications';
import { runsApi, partitionsApi, SANDBOX_LOCATION_NAME } from '@/services/api';
import { openRun } from './runLink';
import { startRun } from './runningAssets';
import { stepTitle } from './stepTitle';

interface Live { id: string; dagster_plus_deployment?: string | null }
interface Step { asset_key?: string; code_location?: string | null; is_partitioned?: boolean; is_materializable?: boolean }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const OVER = ['SUCCESS', 'FAILURE', 'CANCELED'];

/** Follows a run until it is over. Nothing is said when Dagster+ can't be asked for a while: the run goes on without us. */
async function follow(projectId: string, key: string, runId: string, every: number): Promise<string | null> {
  for (let missed = 0, i = 0; missed < 10 && i < 720; i++) {
    await wait(every);
    const { status } = await runsApi.status(projectId, runId).catch(() => ({ status: 'UNKNOWN' }));
    missed = status === 'UNKNOWN' ? missed + 1 : 0;
    if (!OVER.includes(status)) continue;
    const look = { label: 'See the run', onClick: () => openRun(runId) };
    if (status === 'SUCCESS') notify.success(`Done: ${stepTitle(key)} ran.`, { action: look, durationMs: 10000 });
    else if (status === 'CANCELED') notify.info(`The run of ${stepTitle(key)} was stopped.`, { action: look });
    else notify.problem(`The run of ${stepTitle(key)} failed. Open it to see why.`, { action: look });
    return status;
  }
  return null;
}

/**
 * Runs one step on the live deployment, after asking: it is real, and others see it. A step in the sandbox runs on this
 * computer, so that isn't asked. `pickPart` is for a step built in parts, where somebody has to say which one.
 */
export async function runLive(project: Live, step: Step, { pickPart, done, every = 5000 }: { pickPart?: () => void; done?: () => void; every?: number } = {}): Promise<void> {
  const key = step.asset_key;
  if (!key) return;
  const sandbox = step.code_location === SANDBOX_LOCATION_NAME;
  if (step.is_partitioned) {
    pickPart?.();
    notify.info(sandbox ? 'This is built in parts, and the sandbox can\'t run one part yet.' : 'This is built in parts. Pick the one to run.');
    return;
  }
  const where = project.dagster_plus_deployment || 'Dagster+';
  if (!sandbox && !(await confirmDialog(`"${key}" runs now in ${where}, for real. Only this step runs, not the ones before or after it.`, { title: 'Run it on Dagster+?', confirmLabel: 'Run it' }))) return;
  const finished = startRun(project.id, key);
  if (!finished) return;
  try {
    const r = await partitionsApi.runOnDagsterPlus(project.id, key, sandbox);
    if (!r.success) { notify.problem(r.message, { title: `${key} couldn't be started` }); return; }
    if (sandbox || !r.run_id) { notify.success(r.message); return; }
    const runId = r.run_id;
    notify.success(r.message, { action: { label: 'See the run', onClick: () => openRun(runId) }, durationMs: 8000 });
    if (await follow(project.id, key, runId, every)) done?.();
  } catch (e) {
    notify.problem(e, { title: `${key} couldn't be started` });
  } finally {
    finished();
  }
}
