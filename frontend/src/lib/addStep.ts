/**
 * Adds a step from a guided form: installs it (nothing happens if the project has it already), then saves its settings.
 * The form calls this from its own button, so opening the form never waits for an install.
 */
import { notify } from '@/components/Notifications';
import { useProjectStore } from '@/hooks/useProject';
import type { ComponentInstance } from '@/types';
import { API_BASE, projectsApi } from '../services/api';
import { extractComponentId } from './componentId';
import { installViaCli } from './installViaCli';
import { withNewStep } from './newStep';
import { beingAdded, inTurn, saveStep } from './stepEdits';
import { validateProjectOrRollback } from './validateProjectOrRollback';

export interface SavedStep {
  assets_regenerated: boolean;
  regenerate_error?: string | null;
  /** Saved, but a package it needs couldn't be installed. */
  dependency_warning?: string | null;
  /** Only from a save that is checked afterwards: what /undo-save needs to take it back. */
  undo?: string;
  component?: ComponentInstance | null;
}

/** Shown next to the button while it works. */
export const ADDING_HINT = 'Installing what this step needs. The first time can take a few minutes.';

async function post(url: string, send: () => Promise<Response>): Promise<any> {
  const res = await send();
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok) throw new Error(typeof body.detail === 'string' ? body.detail : `Request failed (${res.status}): ${url}`);
  return body;
}

/** `refresh: false` only writes it, for steps that are saved together: the last one loads the project, which checks them all. */
export async function addStep(projectId: string, componentId: string, config: Record<string, any>, isEditing = false, { refresh = true } = {}): Promise<SavedStep> {
  const init = (body: object): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: projectId, ...body }),
  });
  if (!isEditing) await post('install', () => installViaCli(componentId, init({ config: {}, template_only: true })));
  return post('configure', () => saveStep(`${API_BASE}/templates/configure/${componentId}`, init({ config, ...(refresh ? {} : { refresh }) })));
}

const json = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** Saves of a step that haven't been checked yet, the oldest first. */
const unchecked = new Map<string, string[]>();

/**
 * Saves a guided form. The form closes as soon as the settings are written; whether the project still loads with them takes
 * some seconds more, and the step goes back to how it was when it doesn't. Rejects, with the form still open, when the
 * settings couldn't be written.
 */
export async function saveGuided(projectId: string, componentId: string, config: Record<string, any>, how: {
  /** The project may not have this kind of step yet. */
  install?: boolean;
  /** What to say once it works. */
  said: string;
  close: () => void;
  /** More to do once it works. */
  then?: () => Promise<unknown>;
}): Promise<void> {
  const name = String(config.name || componentId);
  const at = `${projectId} ${name}`;
  const current = () => { const p = useProjectStore.getState().currentProject; return p?.id === projectId ? p : null; };
  if (how.install) await post('install', () => installViaCli(componentId, json({ project_id: projectId, config: {}, template_only: true })));
  const saved: SavedStep = await inTurn(async () => {
    const isNew = !current()?.components.some((c) => c.id === name);
    const out = await post('configure', () => saveStep(`${API_BASE}/templates/configure/${componentId}`, json({ project_id: projectId, config, check_later: true })));
    const now = current();
    const step = out.component as ComponentInstance | null | undefined;
    if (now && step) {
      const components = isNew ? [...now.components, step] : now.components.map((c) => (c.id === name ? step : c));
      const graph = isNew ? withNewStep(now, { ...step, is_asset_factory: false }, true) : null;
      useProjectStore.getState().setCurrentProject({ ...now, components, graph: graph ?? now.graph });
    }
    return out;
  });
  const mine = saved.undo;
  if (mine) unchecked.set(at, [...(unchecked.get(at) ?? []), mine]);
  how.close();
  void check();

  async function check() {
    const isLast = () => !mine || unchecked.get(at)?.slice(-1)[0] === mine;
    const read = async () => { const p = await projectsApi.regenerateAssets(projectId, false); if (current()) useProjectStore.getState().setCurrentProject(p); };
    beingAdded.add(name);
    try {
      try {
        await read();
      } catch {
        if (!isLast()) return;
        const undo = () => inTurn(async () => {
          const token = unchecked.get(at)?.pop();
          if (token) await post('undo-save', () => fetch(`${API_BASE}/templates/undo-save`, json({ project_id: projectId, token })));
        });
        const result = await validateProjectOrRollback(projectId, undo, name);
        if (!result.ok) {
          // The save before it had not been checked either.
          while (unchecked.get(at)?.length && !(await validateProjectOrRollback(projectId, undo, name)).ok);
          await read().catch(() => undefined);
          notify.problem(`This change would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
          return;
        }
        notify.warning(result.othersBroken ? `Saved ${name}. Something else stops the project from loading: check ${result.othersBroken[0]}.` : `Saved ${name}. Refresh the canvas to see it.`);
        return;
      }
      if (!isLast()) return; // the later save says how it went
      notify.success(how.said);
      if (saved.dependency_warning) notify.problem(saved.dependency_warning, { title: 'Added, but not ready to run' });
    } finally {
      if (isLast()) unchecked.delete(at);
      beingAdded.delete(name);
    }
    if (!how.then) return;
    await how.then();
    await read().catch(() => undefined);
  }
}

/** Saves what the general form hands back. For places that open that form themselves: without this, a new step is lost when it closes. */
export async function saveStepOfForm(projectId: string, component: ComponentInstance, close: () => void): Promise<void> {
  const settings = component.attributes ?? {};
  const isNew = !useProjectStore.getState().currentProject?.components.some((c) => c.id === component.id);
  const kind = extractComponentId(component.component_type);
  const name = isNew ? String(settings.asset_name || settings.asset_name_prefix || settings.sensor_name || settings.resource_key || kind).split('/').pop()!.replace(/\W/g, '_') : component.id;
  try {
    await saveGuided(projectId, kind, { ...settings, name }, { said: isNew ? `Added ${name}.` : `Saved ${name}.`, close });
  } catch (e) {
    notify.problem(e, { title: 'It wasn’t saved' });
  }
}
