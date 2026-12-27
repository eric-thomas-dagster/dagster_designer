/**
 * Adds a step from a guided form: installs it (nothing happens if the project has it already), then saves its settings.
 * The form calls this from its own button, so opening the form never waits for an install.
 */
import { saveStep } from '@/lib/stepEdits';
import { API_BASE } from '../services/api';
import { installViaCli } from './installViaCli';

export interface SavedStep {
  assets_regenerated: boolean;
  regenerate_error?: string | null;
  /** Saved, but a package it needs couldn't be installed. */
  dependency_warning?: string | null;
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
