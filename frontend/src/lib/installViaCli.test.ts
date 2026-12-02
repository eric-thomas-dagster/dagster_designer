import { describe, it, expect, vi, beforeEach } from 'vitest';

const confirmDialog = vi.fn();
vi.mock('../components/Notifications', () => ({ confirmDialog: (...a: unknown[]) => confirmDialog(...a) }));
vi.mock('../services/api', () => ({ API_BASE: '/api/v1' }));

import { installViaCli } from './installViaCli';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const needsUpgrade = json(409, { detail: { code: 'component_requires_package_upgrade', message: 'pinned too old' } });
const init = { method: 'POST', body: JSON.stringify({ project_id: 'p', template_only: true }) };

beforeEach(() => { confirmDialog.mockReset(); vi.unstubAllGlobals(); });

describe('installViaCli', () => {
  it('passes a normal response straight through without asking', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(200, { ok: 1 })));
    const res = await installViaCli('x', init);
    expect(res.status).toBe(200);
    expect(confirmDialog).not.toHaveBeenCalled();
  });

  it('retries with upgrade_package when the user agrees', async () => {
    const f = vi.fn().mockResolvedValueOnce(needsUpgrade.clone()).mockResolvedValueOnce(json(200, { ok: 1 }));
    vi.stubGlobal('fetch', f);
    confirmDialog.mockResolvedValue(true);
    const res = await installViaCli('x', init);
    expect(res.status).toBe(200);
    expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ project_id: 'p', template_only: true, upgrade_package: true });
  });

  it('returns a readable 409 and does not retry when the user declines', async () => {
    const f = vi.fn().mockResolvedValue(needsUpgrade);
    vi.stubGlobal('fetch', f);
    confirmDialog.mockResolvedValue(false);
    const res = await installViaCli('x', init);
    expect(f).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect((await res.json()).detail).toBe('pinned too old');
  });

  it('leaves unrelated 409s alone', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(409, { detail: 'something else' })));
    const res = await installViaCli('x', init);
    expect((await res.json()).detail).toBe('something else');
    expect(confirmDialog).not.toHaveBeenCalled();
  });
});
