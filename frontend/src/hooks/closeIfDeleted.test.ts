import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() }, projectsApi: { list: vi.fn(), get: vi.fn() } }));
import { projectsApi } from '@/services/api';
import { useProjectStore } from './useProject';

const list = projectsApi.list as unknown as ReturnType<typeof vi.fn>;
const get = projectsApi.get as unknown as ReturnType<typeof vi.fn>;
const open = { id: 'a', name: 'Sales' } as any;

describe('closeIfDeleted', () => {
  beforeEach(() => { vi.clearAllMocks(); useProjectStore.setState({ currentProject: open, projects: [open] }); });

  it('closes the open project once it is really gone, and refreshes the list', async () => {
    list.mockResolvedValue({ projects: [{ id: 'b', name: 'Other' }] });
    get.mockRejectedValue({ response: { status: 404 } });
    expect(await useProjectStore.getState().closeIfDeleted()).toBe('Sales');
    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(['b']);
  });

  it('keeps it open while it is there, or when the server can not say', async () => {
    list.mockResolvedValue({ projects: [open] });
    expect(await useProjectStore.getState().closeIfDeleted()).toBeNull();
    list.mockResolvedValue({ projects: [] });
    get.mockRejectedValue(new Error('Network Error'));
    expect(await useProjectStore.getState().closeIfDeleted()).toBeNull();
    list.mockRejectedValue(new Error('Network Error'));
    expect(await useProjectStore.getState().closeIfDeleted()).toBeNull();
    expect(useProjectStore.getState().currentProject).toBe(open);
  });
});
