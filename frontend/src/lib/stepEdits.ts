/** Undo and Redo for whole steps: one that was just added, whichever screen it was added from, and one that was deleted. */
import { notify } from '@/components/Notifications';
import { useProjectStore } from '@/hooks/useProject';
import { projectsApi } from '@/services/api';
import type { Project } from '@/types';
import type { Edit } from './mapEdits';

const WAIT_MS = 3 * 60_000;

/** The project's own record of its steps, and what the boxes on the map say made them (all there is for some imported projects). */
export const stepIds = (project: Pick<Project, 'components' | 'graph'>) => ({
  listed: (project.components ?? []).map((c) => c.id),
  drawn: [...new Set((project.graph?.nodes ?? []).map((n) => (n.data as any)?.component_id).filter(Boolean).map(String))],
});

/**
 * Says which steps the user has just added. New steps also come from a git pull or another program: those aren't the user's
 * last action here, so only the first ones to show up after `expect()` count.
 */
export function createAddWatcher(onAdded: (projectId: string, ids: string[]) => void, now: () => number = Date.now) {
  let at: string | null = null;
  let known = new Set<string>();
  let expecting = 0;
  const ignored = new Set<string>();
  return {
    expect() { expecting = now(); },
    /** These come back by Undo or Redo. */
    ignore(ids: string[]) { ids.forEach((i) => ignored.add(i)); },
    see(projectId: string | null, ids: ReturnType<typeof stepIds>) {
      if (projectId !== at) { at = projectId; known = new Set([...ids.listed, ...ids.drawn]); expecting = 0; ignored.clear(); return; }
      if (!projectId) return;
      const fresh = (list: string[]) => list.filter((i) => !known.has(i) && !ignored.has(i));
      const added = fresh(ids.listed).length ? fresh(ids.listed) : fresh(ids.drawn);
      // One that is gone may be added again under the same name.
      known = new Set([...ids.listed, ...ids.drawn]);
      known.forEach((i) => ignored.delete(i));
      if (!added.length || !expecting || now() - expecting > WAIT_MS) return;
      expecting = 0;
      onAdded(projectId, added);
    },
  };
}

type StepEdit = Edit & { projectId: string; steps: string[]; undone: boolean };
let edits: StepEdit[] = [];
const listeners = new Set<(edit: Edit) => void>();
const dropped = new Set<(edit: Edit) => void>();

/** The map takes these into its own history. It is closed and opened again while other pages are used, so it asks for the earlier ones too. */
export function onStepEdit(projectId: string | undefined, add: (edit: Edit) => void, forget: (edit: Edit) => void): () => void {
  edits.filter((e) => e.projectId === projectId && !e.undone).forEach(add);
  listeners.add(add);
  dropped.add(forget);
  return () => { listeners.delete(add); dropped.delete(forget); };
}
function record(edit: StepEdit) {
  edits = [...edits.filter((e) => e.projectId === edit.projectId), edit].slice(-50);
  listeners.forEach((l) => l(edit));
}
function forgetEdit(edit: StepEdit) {
  edits = edits.filter((e) => e !== edit);
  dropped.forEach((l) => l(edit));
}

// One at a time: Undo pressed twice quickly waits its turn.
let work: Promise<unknown> = Promise.resolve();
let turn = 0;
const inTurn = <T,>(job: () => Promise<T>): Promise<T> => { const p = work.then(job, job); work = p.catch(() => undefined); return p; };

const show = (project: Project) => { if (useProjectStore.getState().currentProject?.id === project.id) useProjectStore.getState().setCurrentProject(project); };
/** The change shows at once; what the project's own code says about it follows. */
function readAgain(projectId: string) {
  const mine = ++turn;
  void projectsApi.regenerateAssets(projectId, false).then((project) => { if (project && mine === turn) show(project); }).catch(() => undefined);
}

const places = new Map<string, { after?: string; before?: string }>();
/** Where a step was put on the map, for joining its neighbours up again when it goes. */
export function rememberPlace(projectId: string, step: string, place: { after?: string; before?: string }) {
  places.set(`${projectId} ${step}`, place);
}
/** The save that connects a dropped step also reads the whole project, so whoever added the step can wait for that one. */
const connecting = new Map<string, Promise<Project>>();
export function connectingStep(projectId: string, step: string, saving: Promise<Project>) {
  const at = `${projectId} ${step}`;
  connecting.set(at, saving);
  void saving.catch(() => undefined).then(() => setTimeout(() => connecting.delete(at), 5_000));
}
/**
 * Reads the project after a step was added, once: by connecting it when it was dropped next to others, else on its own.
 * Rejects when the project doesn't load with it.
 */
export function readNewStep(projectId: string, step: string, wasDropped: boolean): Promise<Project> {
  const at = `${projectId} ${step}`;
  const read = readOnce(projectId, step, wasDropped);
  reading.set(at, read);
  void read.catch(() => undefined).then(() => setTimeout(() => reading.delete(at), 5_000));
  return read;
}
const reading = new Map<string, Promise<Project>>();
/** False when the step itself breaks the project: whoever added it says so, and connecting it has nothing to add. */
export const newStepLoads = async (projectId: string, step: string): Promise<boolean> =>
  (await reading.get(`${projectId} ${step}`)?.then(() => true, () => false)) ?? true;

async function readOnce(projectId: string, step: string, wasDropped: boolean): Promise<Project> {
  for (let i = 0; wasDropped && i < 10 && !connecting.has(`${projectId} ${step}`); i++) await new Promise((r) => setTimeout(r, 100));
  const connected = await connecting.get(`${projectId} ${step}`)?.catch(() => null);
  return connected ?? projectsApi.regenerateAssets(projectId, false);
}
/** A step that was added a moment ago and breaks the project: it goes, and there is nothing to undo. */
export const dropNewStep = (projectId: string, id: string): Promise<void> => inTurn(async () => {
  const out = await projectsApi.takeOutSteps(projectId, { components: [id], ...placeOf(projectId, [id]) });
  edits.filter((e) => e.projectId === projectId && e.steps.length === 1 && e.steps[0] === id).forEach(forgetEdit);
  show(out.project);
  readAgain(projectId);
});

const placeOf = (projectId: string, ids: string[]) => {
  const nodes = useProjectStore.getState().currentProject?.graph.nodes ?? [];
  const keys = nodes.filter((n) => ids.includes(n.id) || ids.includes((n.data as any)?.component_id)).map((n) => String((n.data as any)?.asset_key || n.id));
  return keys.map((k) => places.get(`${projectId} ${k}`)).find(Boolean) ?? {};
};

function nameOf(ids: string[]): string {
  if (ids.length > 1) return `${ids.length} steps`;
  const step = useProjectStore.getState().currentProject?.components.find((c) => c.id === ids[0]);
  return String(step?.attributes?.asset_name || step?.label || ids[0]);
}

function stepEdit(projectId: string, ids: string[], name: string, wasAdded: boolean, firstToken?: string): StepEdit {
  let token = firstToken;
  const failed = (error: unknown, title: string) => { forgetEdit(edit); notify.problem(error, { title }); };
  const takeOut = () => inTurn(async () => {
    try {
      const out = await projectsApi.takeOutSteps(projectId, { components: ids, ...placeOf(projectId, ids) });
      token = out.token;
      show(out.project);
      readAgain(projectId);
    } catch (e) { failed(e, `${name} could not be taken out`); }
  });
  const putBack = () => inTurn(async () => {
    try {
      watcher.ignore(ids);
      show(await projectsApi.putBackSteps(projectId, token!));
      readAgain(projectId);
    } catch (e) { failed(e, `${name} could not be put back`); }
  });
  const edit: StepEdit = {
    projectId,
    steps: ids,
    undone: false,
    undo: () => { edit.undone = true; void (wasAdded ? takeOut() : putBack()); },
    redo: () => { edit.undone = false; void (wasAdded ? putBack() : takeOut()); },
  };
  return edit;
}

const watcher = createAddWatcher((projectId, ids) => record(stepEdit(projectId, ids, nameOf(ids), true)));
useProjectStore.subscribe((state) => {
  const p = state.currentProject;
  watcher.see(p && !(p as any).is_dagster_plus ? p.id : null, p ? stepIds(p) : { listed: [], drawn: [] });
});

/** Call when the user saves something that can add steps. */
export const expectSteps = () => watcher.expect();

/** `fetch`, for a save that adds a step. */
export const saveStep: typeof fetch = (input, init) => { expectSteps(); return fetch(input, init); };

/** Deletes a step in a way that Undo can bring back. */
export const deleteStep = (projectId: string, id: string): Promise<void> => inTurn(async () => {
  const name = nameOf([id]);
  const out = await projectsApi.takeOutSteps(projectId, { components: [id] });
  record(stepEdit(projectId, [id], name, false, out.token));
  show(out.project);
  readAgain(projectId);
});
