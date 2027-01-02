/** A new pipeline on Dagster+: a draft that becomes one pull request, or real files in the sandbox on this computer. */
import type { BatchInstallItem } from './installViaCli';
import { SANDBOX_LOCATION } from './quickSchedule';
import { authoredApi, designerLocApi, draftsApi } from '@/services/api';

/** The pieces as they go in a draft. They start switched off when the person wants to look first. */
export const draftPieces = (items: BatchInstallItem[], on: boolean) => items.map((i) => {
  const attributes = { ...(i.attributes as Record<string, unknown>) };
  if (!on && attributes.default_status) attributes.default_status = String(attributes.default_status) === 'RUNNING' ? 'STOPPED' : 'stopped';
  return { component_id: i.component_id, name: i.instance_name ?? i.component_id, attributes, ...(i.needs_version && { needs_version: i.needs_version }) };
});

/** Writes these into the sandbox on this computer, getting the parts of the library they need first. */
export async function addToSandbox(projectId: string, pieces: Array<{ component_id: string; name: string; attributes: Record<string, unknown> }>, say: (what: string) => void): Promise<void> {
  const { default: yaml } = await import('js-yaml');
  const { types } = await authoredApi.componentTypes(projectId, SANDBOX_LOCATION);
  const kinds = new Map<string, string>();
  for (const id of new Set(pieces.map((p) => p.component_id))) {
    // Sandbox type names are full paths, such as ds_<id>.components.cron_schedule.component.CronScheduleComponent.
    let type = types.find((t) => t.name.split('.').includes(id))?.name;
    if (!type) {
      say('Getting the sandbox ready for it. This takes about half a minute the first time…');
      type = (await designerLocApi.installCommunityComponent(projectId, id)).component_type ?? undefined;
    }
    if (!type) throw new Error('The sandbox could not get a part it needs.');
    kinds.set(id, type);
  }
  for (const p of pieces) {
    const type = kinds.get(p.component_id)!;
    await designerLocApi.scaffoldComponent(projectId, { component_type: type, component_id: p.name, attributes_yaml: yaml.dump({ type, attributes: p.attributes }, { lineWidth: 100 }) });
  }
}

/** Saves it, and says where it went. */
export async function saveLivePipeline(o: { projectId: string; deployment?: string | null; place: string; title: string; items: BatchInstallItem[]; on: boolean; say: (what: string) => void }): Promise<'sandbox' | 'draft'> {
  const { default: yaml } = await import('js-yaml');
  const pieces = draftPieces(o.items, o.on);
  if (o.place !== SANDBOX_LOCATION) {
    const types = await Promise.all(pieces.map((p) => authoredApi.libraryType(o.projectId, p.component_id)));
    const docs = pieces.map((p, i) => yaml.dump({ type: types[i].type, attributes: p.attributes }, { lineWidth: 100 }));
    await draftsApi.create(o.projectId, { location_name: o.place, deployment_name: o.deployment || null, component_type: types[0].type, component_id: pieces[0].name, title: o.title, pieces, attributes: docs.join('---\n') });
    return 'draft';
  }
  await addToSandbox(o.projectId, pieces, o.say);
  return 'sandbox';
}
