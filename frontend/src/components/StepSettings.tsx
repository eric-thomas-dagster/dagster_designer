import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Settings } from 'lucide-react';
import type { ComponentInstance } from '@/types';
import { isAgentFlow } from '@/lib/agentFlow';
import { openSlack, slackProblem, touchesSlack, ownSettings } from '@/lib/agentSlack';
import { showAgentProblem } from '@/lib/agentProblems';
import { friendlyError } from '@/lib/friendlyError';
import { usePrepareCheck } from '@/hooks/usePrepareCheck';
import { useProjectStore } from '@/hooks/useProject';
import { useUnsavedChangesStore } from '@/hooks/useUnsavedChanges';
import { essentialSettings, settingsToSave } from '@/lib/stepSettings';
import { useSaveSlackAgent } from './AgentSlack';
import { notify } from './Notifications';
import { InlineAttributesForm } from './InlineAttributesForm';
import { pickSpecializedSidebar } from './SpecializedSidebar';

interface StepSettingsProps {
  component: ComponentInstance;
  schema: { properties?: Record<string, any>; required?: string[] } | undefined;
  /** The step's settings can't be read as a form; "All settings" then opens its file, when there is one. */
  unreadable?: boolean;
  canOpenAll?: boolean;
  onOpenAll: () => void;
  /** Saves and checks the project still loads; undoes the change and says so if it doesn't. */
  onSave: (component: ComponentInstance) => Promise<void>;
  knownSchemas?: Record<string, { columns: string[]; dtypes: Record<string, string> }>;
  availableAssets?: string[];
}

/** Settings that were changed and not saved yet, by step: clicking another step takes this one off the screen. */
const unsaved = new Map<string, { from: string; values: Record<string, any> }>();

/** What this step reads or does, right where you click it: its main settings, with the full form one click away. */
export function StepSettings({
  component, schema, unreadable, canOpenAll = true, onOpenAll, onSave, knownSchemas, availableAssets,
}: StepSettingsProps) {
  const projectId = useProjectStore((s) => s.currentProject?.id);
  usePrepareCheck(projectId, component.id);
  // By content: the project is reloaded while someone is typing, and that must not undo what they typed.
  const mine = `${projectId}/${component.id}`;
  const savedText = JSON.stringify(component.attributes || {});
  const saved = useMemo<Record<string, any>>(() => JSON.parse(savedText), [savedText]);
  const [values, setValues] = useState<Record<string, any>>(() => { const kept = unsaved.get(mine); return kept?.from === savedText ? kept.values : saved; });
  const [saving, setSaving] = useState(false);
  const saveSlackAgent = useSaveSlackAgent();
  const dirty = JSON.stringify(settingsToSave(values, saved)) !== JSON.stringify(saved);

  const setDirty = useUnsavedChangesStore((s) => s.setDirty);

  const shown = useRef(savedText);
  useEffect(() => { if (shown.current !== savedText) { shown.current = savedText; setValues(saved); } }, [saved, savedText]);
  useEffect(() => {
    if (dirty) unsaved.set(mine, { from: savedText, values });
    else unsaved.delete(mine);
    setDirty('stepSettings', unsaved.size > 0);
  }, [dirty, mine, savedText, values, setDirty]);

  // Joins, filters and the like have an editor made for them.
  const Specialized = unreadable ? null : pickSpecializedSidebar(component.component_type);
  const change = (name: string, val: any) => setValues((prev) => ({ ...prev, [name]: val }));
  const fields = useMemo(() => essentialSettings(schema?.properties, schema?.required, saved), [schema, saved]);
  const save = async () => {
    setSaving(true);
    try {
      const { currentProject, loadProject } = useProjectStore.getState();
      const plain = ownSettings(settingsToSave(values, saved));
      const view = isAgentFlow(component.component_type) && currentProject ? openSlack(currentProject.components, values) : null;
      if (!view || !currentProject || !touchesSlack(currentProject.components, view, saved)) return await onSave({ ...component, attributes: plain });
      const problem = slackProblem(view);
      if (problem) { showAgentProblem(problem); return notify.error(problem); }
      const done = await saveSlackAgent(component.id, view, saved);
      if (!done) return;
      await loadProject(currentProject.id);
      notify.success(`Saved ${component.label || component.id}.`);
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      notify.error([f.summary, f.hint].filter(Boolean).join(' '));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Step settings">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-gray-700">Settings</h3>
        <button
          onClick={onOpenAll}
          disabled={!canOpenAll}
          className="inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          <Settings className="h-3.5 w-3.5" /> {unreadable ? 'Open its file' : 'All settings'}
        </button>
      </div>
      {(Specialized || (fields.length > 0 && schema?.properties)) && (
        <fieldset disabled={saving} className="min-w-0 rounded-md border border-gray-200 p-3">
          {Specialized ? (
            <Suspense fallback={<div className="text-xs text-gray-500">Loading…</div>}>
              <Specialized attributes={values} onChange={change} onOpenAdvanced={onOpenAll} componentType={component.component_type} properties={schema?.properties} />
            </Suspense>
          ) : <InlineAttributesForm
            properties={schema!.properties!}
            required={schema!.required}
            values={values}
            onChange={change}
            knownSchemas={knownSchemas}
            availableAssets={availableAssets}
            onlyFields={fields}
            friendly
          />}
          {dirty && (
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={save}
                className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60"
              >
                {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                {saving ? 'Saving and checking…' : 'Save'}
              </button>
              {!saving && (
                <button onClick={() => setValues(saved)} className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100">
                  Cancel
                </button>
              )}
            </div>
          )}
        </fieldset>
      )}
    </section>
  );
}
