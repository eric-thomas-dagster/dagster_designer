import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/api', () => ({ default: {}, API_BASE: '/api/v1', aiFixApi: {} }));
vi.mock('@/components/Notifications', () => ({ confirmDialog: vi.fn(), notify: {} }));

import { consentMessage } from './expertSkill';

describe('consentMessage', () => {
  it('names only the missing skills', () => {
    const both = consentMessage({ expert: false, community: false });
    expect(both).toContain('dagster-expert');
    expect(both).toContain('dagster-community-components');
    const one = consentMessage({ expert: true, community: false });
    expect(one).not.toContain('Dagster\'s official skill');
    expect(one).toContain('dagster-community-components');
  });
  it('says what happens and how to undo it', () => {
    const m = consentMessage({ expert: false, community: false });
    expect(m).toMatch(/does not touch your projects/);
    expect(m).toMatch(/plugin uninstall/);
  });
});
