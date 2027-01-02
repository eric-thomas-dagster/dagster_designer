import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const problem = vi.hoisted(() => vi.fn());
vi.mock('@/components/Notifications', () => ({ notify: { problem, success: vi.fn() } }));
vi.mock('@/services/api', () => ({
  default: { get: vi.fn() },
  projectsApi: { list: vi.fn(), get: vi.fn(), dependencyStatus: vi.fn(), getLiveStatus: vi.fn(), ensureDependencies: vi.fn(), update: vi.fn(), validate: vi.fn() },
}));
import api, { projectsApi } from '@/services/api';
import { onlyMoved, sayAbout, useProjectStore } from './useProject';

const on = projectsApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const project = (id: string, over: object = {}) => ({ id, name: id, components: [], graph: { nodes: [], edges: [] }, ...over }) as any;
const later = <T,>() => { let done!: (v: T) => void; let fail!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { done = a; fail = b; }); return { promise, done, fail }; };
const shown = () => useProjectStore.getState().currentProject?.id;

beforeEach(() => {
  vi.clearAllMocks();
  on.list.mockResolvedValue({ projects: [project('a'), project('b')] });
  on.get.mockImplementation(async (id: string) => project(id));
  on.dependencyStatus.mockResolvedValue({ status: 'idle' });
  on.getLiveStatus.mockResolvedValue({});
  on.ensureDependencies.mockResolvedValue({ state: 'done' });
  on.update.mockResolvedValue({});
  on.validate.mockResolvedValue({ valid: true });
  useProjectStore.setState({ currentProject: project('a'), openingId: null, dependencyInstallStatus: 'idle', assetGenerationStatus: 'idle' });
});

describe('opening another project', () => {
  it('stays there when work on the one that was left finishes', async () => {
    await useProjectStore.getState().loadProject('b', { open: true });
    await useProjectStore.getState().loadProject('a'); // what a run, a save or an import does at its end
    useProjectStore.getState().setCurrentProject(project('a'));
    expect(shown()).toBe('b');
  });

  it('shows the one that was picked last, whichever answers first', async () => {
    const a = later<any>(); const b = later<any>();
    useProjectStore.setState({ currentProject: null });
    on.get.mockImplementation((id: string) => (id === 'a' ? a.promise : b.promise));
    const first = useProjectStore.getState().loadProject('a', { open: true });
    const second = useProjectStore.getState().loadProject('b', { open: true });
    b.done(project('b')); await second;
    a.done(project('a')); await first;
    expect(shown()).toBe('b');
  });

  it('does not show what a check of the one that was left came to', async () => {
    await useProjectStore.getState().loadProject('b', { open: true });
    sayAbout('a', { validationStatus: 'error', validationError: 'broken' });
    expect(useProjectStore.getState().validationStatus).toBe('idle');
    sayAbout('b', { validationStatus: 'success' });
    expect(useProjectStore.getState().validationStatus).toBe('success');
  });

  it("does not carry over the other one's problems", async () => {
    useProjectStore.setState({ assetGenerationStatus: 'error', assetGenerationError: 'Broken', validationStatus: 'error', validationError: 'Bad' });
    await useProjectStore.getState().loadProject('b', { open: true });
    expect(useProjectStore.getState()).toMatchObject({ assetGenerationStatus: 'idle', assetGenerationError: null, validationStatus: 'idle', validationError: null });
  });

  it('keeps the setup of the one that was left to itself', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { status: 'error', error: 'No network', output: '' } } as any);
    await useProjectStore.getState().loadProject('b', { open: true });
    await useProjectStore.getState().pollDependencyStatus('a');
    expect(useProjectStore.getState().dependencyInstallStatus).toBe('idle');
  });

  it('says when it could not be opened', async () => {
    on.get.mockRejectedValue(new Error('Network Error'));
    await useProjectStore.getState().loadProject('b', { open: true });
    await vi.waitFor(() => expect(problem).toHaveBeenCalledWith(expect.anything(), { title: 'Could not open the project' }));
    expect(useProjectStore.getState().isLoading).toBe(false);
  });
});

it('an older read of a project never replaces a newer one', async () => {
  const old = later<any>();
  on.get.mockReturnValueOnce(old.promise).mockResolvedValueOnce(project('a', { name: 'new' }));
  const first = useProjectStore.getState().loadProject('a');
  await useProjectStore.getState().loadProject('a');
  old.done(project('a', { name: 'old' })); await first;
  expect(useProjectStore.getState().currentProject?.name).toBe('new');
});

describe('changes on the map', () => {
  const step = (x: number, owner = 'me') => [{ id: 's', type: 'asset', node_kind: 'asset', position: { x, y: 0 }, data: { label: 's', owner } }] as any;
  const save = () => vi.advanceTimersByTimeAsync(1600);
  beforeEach(() => { vi.useFakeTimers(); useProjectStore.setState({ currentProject: project('a', { graph: { nodes: step(0), edges: [] } }) }); });
  afterEach(async () => { await save(); vi.useRealTimers(); });

  it('saves the last one when another project is opened right after it', async () => {
    void useProjectStore.getState().updateGraph(step(50), []);
    await useProjectStore.getState().loadProject('b', { open: true });
    expect(on.update).toHaveBeenCalledTimes(1);
    expect(on.update.mock.calls[0][0]).toBe('a');
    expect(on.update.mock.calls[0][1].graph.nodes[0].position.x).toBe(50);
  });

  it('puts back every change the project does not load with, not only the first', async () => {
    void useProjectStore.getState().updateGraph(step(0, 'fine'), []);
    await save();
    on.validate.mockResolvedValue({ valid: false, error: 'Bad' });
    void useProjectStore.getState().updateGraph(step(0, 'wrong'), []);
    await save();
    await vi.waitFor(() => expect((useProjectStore.getState().currentProject!.graph.nodes[0].data as any).owner).toBe('fine'));
    expect(on.update.mock.lastCall?.[1].graph.nodes[0].data.owner).toBe('fine');
  });

  it('saves nothing when nothing changed: the Map only laid it out', async () => {
    useProjectStore.setState((s) => ({ currentProject: { ...s.currentProject!, graph: { nodes: step(50), edges: [{ id: 'e', source: 'a', target: 'b' }] } } as any }));
    void useProjectStore.getState().updateGraph([{ ...step(50)[0], data: { ...step(50)[0].data, is_dagster_plus: false } }], [{ id: 'e', source: 'a', target: 'b', sourceHandle: 'right', is_custom: false }]);
    await save();
    expect(on.update).not.toHaveBeenCalled();
    void useProjectStore.getState().updateGraph(step(50), []); // a line taken away is a change
    await save();
    expect(on.update).toHaveBeenCalledTimes(1);
  });

  it('says when a change could not be saved', async () => {
    on.update.mockRejectedValue(new Error('Network Error'));
    void useProjectStore.getState().updateGraph(step(70), []);
    await save();
    await vi.waitFor(() => expect(problem).toHaveBeenCalledWith(expect.anything(), { title: 'Your last change on the map was not saved' }));
  });
});

it('a check that failed since the project was read shows on the map', async () => {
  const node = { id: 'a', node_kind: 'asset', position: { x: 0, y: 0 }, data: { asset_key: 'a', checks: [{ name: 'no_doubles', key: 'a:no_doubles', last_status: 'pass' }, { name: 'other' }] } };
  useProjectStore.setState({ currentProject: { id: 'p', graph: { nodes: [node], edges: [] } } as any });
  vi.spyOn(projectsApi, 'getLiveStatus').mockResolvedValue({ a: { check_results: { no_doubles: { last_status: 'fail', last_run_at: 'now' } } } });
  await useProjectStore.getState().refreshLiveStatus('p');
  const after = useProjectStore.getState().currentProject!.graph.nodes[0];
  expect(after.data.checks).toEqual([{ name: 'no_doubles', key: 'a:no_doubles', last_status: 'fail', last_run_at: 'now' }, { name: 'other' }]);
  expect(after.data).not.toHaveProperty('check_results');
  expect(onlyMoved([node as any], [after])).toBe(true); // not a change to save
});
