// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const said = vi.hoisted(() => ({ confirm: vi.fn(), success: vi.fn(), info: vi.fn(), problem: vi.fn(), run: vi.fn(), status: vi.fn() }));
vi.mock('@/components/Notifications', () => ({ confirmDialog: said.confirm, notify: { success: said.success, info: said.info, problem: said.problem } }));
vi.mock('@/services/api', () => ({ SANDBOX_LOCATION_NAME: '__sandbox__', partitionsApi: { runOnDagsterPlus: said.run }, runsApi: { status: said.status } }));
import { runLive } from './liveRun';
import { isRunning } from './runningAssets';

const project = { id: 'p', dagster_plus_deployment: 'prod' };
beforeEach(() => {
  Object.values(said).forEach((f) => f.mockReset());
  said.confirm.mockResolvedValue(true);
  said.run.mockResolvedValue({ success: true, message: 'Started a run of orders.', run_id: 'r1' });
});

describe('running a step on Dagster+', () => {
  it('asks first, naming the step and the deployment, and starts nothing on no', async () => {
    said.confirm.mockResolvedValue(false);
    await runLive(project, { asset_key: 'orders' });
    expect(said.confirm.mock.calls[0][0]).toMatch(/"orders".*prod/);
    expect(said.run).not.toHaveBeenCalled();
    expect(isRunning('p', 'orders')).toBe(false);
  });
  it('shows it as running until the run is over, then says how it went', async () => {
    const seen: boolean[] = [];
    said.status.mockImplementation(async () => { seen.push(isRunning('p', 'orders')); return { status: seen.length < 2 ? 'STARTED' : 'FAILURE' }; });
    const done = vi.fn();
    await runLive(project, { asset_key: 'orders' }, { done, every: 1 });
    expect(seen).toEqual([true, true]);
    expect(said.problem.mock.calls[0][0]).toContain('failed');
    expect(done).toHaveBeenCalledOnce();
    expect(isRunning('p', 'orders')).toBe(false);
  });
  it('stops watching when Dagster+ keeps not answering', async () => {
    said.status.mockRejectedValue(new Error('offline'));
    await runLive(project, { asset_key: 'orders' }, { every: 1 });
    expect(said.status).toHaveBeenCalledTimes(10);
    expect(said.problem).not.toHaveBeenCalled();
  });
  it('lets the person pick a part of a step built in parts', async () => {
    const pickPart = vi.fn();
    await runLive(project, { asset_key: 'orders', is_partitioned: true }, { pickPart });
    expect(pickPart).toHaveBeenCalled();
    expect(said.run).not.toHaveBeenCalled();
  });
  it("runs a sandbox step without asking: it's only on this computer", async () => {
    await runLive(project, { asset_key: 'orders', code_location: '__sandbox__' });
    expect(said.confirm).not.toHaveBeenCalled();
    expect(said.run).toHaveBeenCalledWith('p', 'orders', true);
  });
});
