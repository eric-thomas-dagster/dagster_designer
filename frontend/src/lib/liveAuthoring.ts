import type { ConfigureAuthoringPayload } from '@/components/AddComponentModal';
import { authoredApi } from '@/services/api';

/** The form of a library part, for a draft in a project on Dagster+. Nothing is installed or changed. */
export async function fromLibrary(projectId: string, deployment: string | null, location: string, part: { id: string; name: string; category: string; description?: string }, initialAttributes: Record<string, any> = {}): Promise<ConfigureAuthoringPayload> {
  const [form, assets, others] = await Promise.all([
    authoredApi.libraryType(projectId, part.id),
    // Only to pick from in the form: without them the names can still be typed.
    authoredApi.assets(projectId, deployment || undefined, location).catch(() => null),
    authoredApi.primitives(projectId, deployment || undefined, location).catch(() => null),
  ]);
  return {
    componentType: form.type, displayName: part.name, initialAttributes, location, deployment, target: 'cloud_draft',
    schema: { type: form.type, name: part.name, module: '', description: part.description ?? '', category: part.category, attributes: {}, schema: form.schema ?? {} } as ConfigureAuthoringPayload['schema'],
    availableAssets: assets?.asset_keys ?? [], availableJobs: others?.jobs ?? [], availableSchedules: others?.schedules ?? [], availableSensors: others?.sensors ?? [],
  };
}
