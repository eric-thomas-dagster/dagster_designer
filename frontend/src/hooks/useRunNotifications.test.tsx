// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notify } from '@/components/Notifications';
import { agentsApi, runsApi } from '@/services/api';
import { willTell } from '@/lib/runResult';
import { useProjectStore } from './useProject';
import { useRunNotifications } from './useRunNotifications';

const now = () => Date.now() / 1000;
const run = (job_name: string, status: string) => ({ run_id: job_name, job_name, status, assets: ['inbox_replies'], asset_count: 6, start_time: now() - 5, end_time: status === 'SUCCESS' ? now() : null });
const waiting = { component: 'c', agent: 'inbox', step: 'approval', key: 'k', asked_at: '', summary: '', preview: '', fingerprint: '', resumes: true };
let query: any, approvals: any, info: any, success: any;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(runsApi, 'checksNotPassed').mockResolvedValue([]);
  query = vi.spyOn(runsApi, 'query'); approvals = vi.spyOn(agentsApi, 'approvals');
  info = vi.spyOn(notify, 'info').mockReturnValue('' as never); success = vi.spyOn(notify, 'success').mockReturnValue('' as never);
  useProjectStore.setState({ currentProject: { id: 'p', name: 'Shop', components: [{ id: 'c', attributes: { steps: [{ id: 'approval', op: 'approve' }] } }], graph: { nodes: [], edges: [] } } as any, projects: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const finish = async (job: string, asked: any[]) => {
  approvals.mockResolvedValue({ approvals: asked });
  query.mockResolvedValue({ runs: [run(job, 'STARTED')] });
  renderHook(() => useRunNotifications());
  await act(() => vi.advanceTimersByTimeAsync(100));
  query.mockResolvedValue({ runs: [run(job, 'SUCCESS')] });
  await act(() => vi.advanceTimersByTimeAsync(15_100));
};

it('says an agent waits, with a button to answer, and not that it finished', async () => {
  await finish('__ASSET_JOB', [{ ...waiting, asked_at: new Date(Date.now() - 2_000).toISOString() }]);
  expect(info).toHaveBeenCalledWith('Inbox waits for your yes or no.', expect.objectContaining({ action: expect.objectContaining({ label: 'Answer' }) }));
  expect(success).not.toHaveBeenCalled();
});

it('says it carried on, and nothing about only looking', async () => {
  await finish('inbox_approval_resume_job', []);
  expect(success).toHaveBeenCalledWith('Inbox carried on after your answer.', expect.anything());
  cleanup(); success.mockClear();
  await finish('inbox_pending_approvals_job', []);
  expect(success).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
});

it('leaves it to the click that started a run to say how it went', async () => {
  const error = vi.spyOn(notify, 'error').mockReturnValue('' as never);
  willTell(['+inbox_replies']);
  for (const status of ['SUCCESS', 'FAILURE']) {
    query.mockResolvedValue({ runs: [run('__ASSET_JOB', 'STARTED')] });
    renderHook(() => useRunNotifications());
    await act(() => vi.advanceTimersByTimeAsync(100));
    query.mockResolvedValue({ runs: [{ ...run('__ASSET_JOB', status), end_time: now() }] });
    await act(() => vi.advanceTimersByTimeAsync(15_100));
    cleanup();
  }
  expect(success).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});
