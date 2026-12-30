import { afterEach, expect, it, vi } from 'vitest';
import { notify } from '@/components/Notifications';
import { pipelinesApi } from '@/services/api';
import { watchLaunch } from './launchWatch';

afterEach(() => vi.restoreAllMocks());
const answers = (...l: any[]) => { const f = vi.spyOn(pipelinesApi, 'launched'); l.forEach((x) => f.mockResolvedValueOnce(x)); return f; };

it('says so when it never got going', async () => {
  const told = vi.spyOn(notify, 'problem').mockImplementation(() => 0 as any);
  answers({ state: 'running' }, { state: 'failed', started: false, stdout: '', stderr: 'Error: no such job' });
  await watchLaunch('p', 'l', 'Nightly', 1);
  expect(told.mock.calls[0][1]).toMatchObject({ title: "Nightly didn't start" });
});

it('leaves a run that started to tell its own story', async () => {
  const told = vi.spyOn(notify, 'problem').mockImplementation(() => 0 as any);
  answers({ state: 'failed', started: true, stdout: '', stderr: 'boom' });
  await watchLaunch('p', 'l', 'Nightly', 1);
  await watchLaunch('p', null, 'Nightly', 1);
  expect(told).not.toHaveBeenCalled();
});
