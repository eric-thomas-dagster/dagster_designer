import type { ReactNode } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { SavedKeyField } from './SavedKeyField';

/** A key in a guided screen: pick a saved one, paste one, or copy it from Dagster+. The setting only gets its name. In a project
 *  on Dagster+, where nothing is on this computer, `children` is shown instead: a plain box for the name. */
export function KeyNameField({ label, usual, value, onChange, optional = false, oneService, children }: {
  label: string;
  /** What this key is usually called, such as OPENAI_API_KEY. A pasted one gets this name. */
  usual: string;
  value: string;
  onChange: (name: string) => void;
  /** It may stay empty: the step then looks for the usual name. */
  optional?: boolean;
  oneService?: boolean;
  children: ReactNode;
}) {
  const { currentProject } = useProjectStore();
  if (!currentProject || currentProject.is_dagster_plus) {
    return <>{children}<p className="mt-0.5 text-[10px] text-gray-400">The name it has on Dagster+, not the value itself.</p></>;
  }
  return (
    <div role="group" aria-label={label}>
      {/* Starts over for another service, so a key pasted for one isn't kept for the next. */}
      <SavedKeyField key={usual} projectId={currentProject.id} componentType={usual.split('_')[0].toLowerCase()} field={usual.toLowerCase()} value={value} onChange={(name) => onChange(name.trim())} oneService={oneService} />
      {optional && !value && <p className="mt-0.5 text-[10px] text-gray-400">Left empty, it uses {usual}.</p>}
    </div>
  );
}
