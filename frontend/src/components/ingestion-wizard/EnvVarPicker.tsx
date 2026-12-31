import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, KeyRound, Loader2, Plus } from 'lucide-react';
import { envVarsApi } from '@/services/api';
import { notify } from '../Notifications';
import { KeyFromPlus } from '../KeyFromPlus';
import { isValidEnvName } from '@/lib/ingestionWizardFlow';

export const envVarsQueryKey = (projectId: string) => ['ingestion-wizard-env-vars', projectId];

/** The project's environment variables (names + whether each is sensitive). Empty list if they can't be read. */
export function useProjectEnvVars(projectId: string) {
  return useQuery({
    queryKey: envVarsQueryKey(projectId),
    queryFn: async () => {
      try {
        return (await envVarsApi.get(projectId)).variables;
      } catch {
        return [];
      }
    },
    staleTime: 15_000,
  });
}

/** Add one variable, keeping all the others as they are (the API replaces the whole list). */
export function useCreateEnvVar(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ key, value }: { key: string; value: string }) => {
      const current = (await envVarsApi.get(projectId)).variables;
      const others = current.filter((v) => v.key !== key);
      await envVarsApi.update(projectId, [...others, { key, value, is_sensitive: true }]);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: envVarsQueryKey(projectId) }),
    onError: (e: Error) => notify.error(`Couldn't save the variable: ${e.message}`),
  });
}

/** Inline form to create a variable without leaving the wizard. */
export function CreateEnvVarForm({
  projectId,
  initialName,
  onCreated,
  onCancel,
}: {
  projectId: string;
  initialName: string;
  onCreated: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [value, setValue] = useState('');
  const create = useCreateEnvVar(projectId);
  const valid = isValidEnvName(name) && value.length > 0;
  const submit = async () => {
    await create.mutateAsync({ key: name, value });
    notify.success(`${name} saved to this project's .env`);
    onCreated(name);
  };
  return (
    <div className="mt-2 rounded-md border border-blue-200 bg-blue-50/50 p-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs text-gray-600">
          Variable name
          <input
            value={name}
            onChange={(e) => setName(e.target.value.toUpperCase())}
            className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 font-mono text-sm"
            placeholder="MY_API_KEY"
          />
        </label>
        <label className="text-xs text-gray-600">
          Value
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoComplete="off"
            className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
            placeholder="Stored in the project's .env, never in the YAML"
          />
        </label>
      </div>
      {name && !isValidEnvName(name) && (
        <p className="text-xs text-amber-700">Use capital letters, digits and underscores, starting with a letter or underscore.</p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={!valid || create.isPending}
          onClick={submit}
          className="inline-flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
        >
          {create.isPending && <Loader2 className="h-3 w-3 animate-spin" />} Save variable
        </button>
        <button type="button" onClick={onCancel} className="text-xs text-gray-600 hover:underline">Cancel</button>
      </div>
    </div>
  );
}

/**
 * Picks the NAME of an environment variable. Lists what the project already has, flags a name that isn't defined yet or is still empty,
 * and lets you create it on the spot -- so a credential never has to be pasted into the config.
 */
export function EnvVarPicker({
  projectId,
  value,
  onChange,
  suggestion,
  canCreate = true,
  placeholder = 'Choose or type a variable name',
}: {
  projectId: string;
  value: string;
  onChange: (name: string) => void;
  suggestion: string;
  /** Dagster+ projects keep secrets in the cloud, not a local .env. */
  canCreate?: boolean;
  placeholder?: string;
}) {
  const listId = useId();
  const { data: vars, isLoading } = useProjectEnvVars(projectId);
  const [creating, setCreating] = useState(false);
  const saved = value ? vars?.find((v) => v.key === value) : undefined;
  const defined = !!saved?.value.trim();

  useEffect(() => {
    if (defined) setCreating(false);
  }, [defined]);

  return (
    <div>
      <div className="relative">
        <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        <input
          list={listId}
          value={value}
          onChange={(e) => onChange(e.target.value.trim())}
          placeholder={placeholder}
          className="w-full rounded-md border border-gray-300 py-2 pl-8 pr-3 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
        <datalist id={listId}>
          {(vars ?? []).map((v) => (
            <option key={v.key} value={v.key} />
          ))}
        </datalist>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {isLoading ? (
          <span className="text-gray-400">Checking variables…</span>
        ) : defined ? (
          <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> Defined in this project</span>
        ) : saved ? (
          <span className="inline-flex items-center gap-1 text-amber-700"><AlertTriangle className="h-3.5 w-3.5" /> Still empty. Fill it in before you run this</span>
        ) : value ? (
          <span className="inline-flex items-center gap-1 text-amber-700"><AlertTriangle className="h-3.5 w-3.5" /> Not defined yet — the project still loads, but runs fail until it is set</span>
        ) : (
          <span className="text-gray-500">{(vars ?? []).length} variable{(vars ?? []).length === 1 ? '' : 's'} available</span>
        )}
        {canCreate && !defined && !creating && (
          <button type="button" onClick={() => setCreating(true)} className="inline-flex items-center gap-1 font-medium text-blue-600 hover:underline">
            <Plus className="h-3 w-3" /> {saved ? 'Fill it in' : value ? `Create ${value}` : 'Create new variable'}
          </button>
        )}
        {!canCreate && !defined && (
          <span className="text-gray-500">Add it under Environment Variables for this deployment.</span>
        )}
      </div>
      {canCreate && vars && !defined && !creating && <KeyFromPlus projectId={projectId} names={[value || suggestion]} sayName={!value} onCopied={(name) => { if (name !== value) onChange(name); }} />}
      {creating && canCreate && (
        <CreateEnvVarForm
          projectId={projectId}
          initialName={value || suggestion}
          onCreated={(name) => {
            onChange(name);
            setCreating(false);
          }}
          onCancel={() => setCreating(false)}
        />
      )}
    </div>
  );
}
