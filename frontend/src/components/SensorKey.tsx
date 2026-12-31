import { useProjectStore } from '@/hooks/useProject';
import { KeyOrValue } from './KeyOrValue';
import { SavedKeyField } from './SavedKeyField';

/** A sensor's key: one saved in this project, one copied from Dagster+, or typed in. On Dagster+ itself, a plain box. */
export function SensorKey({ service, field, value, onChange, placeholder, secret = true, byName = false }: {
  service: string; field: string; value: string; onChange: (value: string) => void; placeholder?: string; secret?: boolean;
  /** The setting takes the name of a saved key, not the key. */
  byName?: boolean;
}) {
  const { currentProject } = useProjectStore();
  if (!currentProject || currentProject.is_dagster_plus) return (
    <input type={secret && !byName ? 'password' : 'text'} value={value} onChange={(e) => onChange(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-md" placeholder={placeholder} />
  );
  const props = { projectId: currentProject.id, componentType: service, field, value, onChange };
  return byName ? <SavedKeyField {...props} /> : <KeyOrValue {...props} secret={secret} />;
}
