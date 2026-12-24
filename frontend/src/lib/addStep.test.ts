import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../components/Notifications', () => ({ confirmDialog: vi.fn(), notify: { info: vi.fn() } }));
vi.mock('../services/api', () => ({ API_BASE: '/api/v1' }));

import { addStep } from './addStep';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
beforeEach(() => vi.unstubAllGlobals());

describe('addStep', () => {
  it('installs, then saves the settings', async () => {
    const f = vi.fn().mockResolvedValueOnce(json(200, {})).mockResolvedValueOnce(json(200, { assets_regenerated: true }));
    vi.stubGlobal('fetch', f);
    expect(await addStep('p', 'rag_pipeline', { asset_name: 'qa' })).toEqual({ assets_regenerated: true });
    expect(f.mock.calls.map((c) => c[0])).toEqual(['/api/v1/templates/install-via-cli/rag_pipeline', '/api/v1/templates/configure/rag_pipeline']);
    expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ project_id: 'p', config: { asset_name: 'qa' } });
  });

  it('only saves when the step is already there', async () => {
    const f = vi.fn().mockResolvedValue(json(200, { assets_regenerated: true }));
    vi.stubGlobal('fetch', f);
    await addStep('p', 'rag_pipeline', {}, true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('saves nothing when the install fails, and says why', async () => {
    const f = vi.fn().mockResolvedValue(json(500, { detail: 'no network' }));
    vi.stubGlobal('fetch', f);
    await expect(addStep('p', 'rag_pipeline', {})).rejects.toThrow('no network');
    expect(f).toHaveBeenCalledTimes(1);
  });
});
