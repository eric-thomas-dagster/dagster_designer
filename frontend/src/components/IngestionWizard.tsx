import { useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import yaml from 'js-yaml';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Loader2, X } from 'lucide-react';
import { useComponent } from '@/hooks/useComponentRegistry';
import { useProjectStore } from '@/hooks/useProject';
import type { ComponentInstance } from '@/types';
import { CreateEnvVarForm, EnvVarPicker, useProjectEnvVars } from './ingestion-wizard/EnvVarPicker';
import { FieldShell, SchemaField } from './ingestion-wizard/SchemaField';
import { FILE_SOURCES, applyOverrides, componentIdFromType } from '@/lib/ingestionOverrides';
import {
  PARTITION_KINDS, NO_PARTITIONS, assembleDestinationUrl, buildAttributes, defaultAssetName, envVarCounterpart,
  groupFields, isRequired, isSecretValueField, isTimePartition, isVisible, labelFor, missingDestinationFields, missingRequiredNames, partitionProblem, splitConnectFields,
  referencedEnvVars, sanitizeAssetName, suggestEnvName, type ComponentSchemaShape, type DestinationOption,
  type FieldSchema, type WizardState,
} from '@/lib/ingestionWizard';

type Props = {
  componentType: string;
  onClose: () => void;
  /** Same handler the full configuration form uses, so saving behaves identically. */
  onSave: (component: ComponentInstance) => void | Promise<void>;
  /** Escape hatch to the full schema-driven form. */
  onUseFullForm: (componentType: string) => void;
};

type StepId = 'connect' | 'destination' | 'partitions' | 'review';
const STEP_LABEL: Record<StepId, string> = { connect: 'Connect', destination: 'Destination', partitions: 'Partitions', review: 'Review' };
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

export function IngestionWizard({ componentType, onClose, onSave, onUseFullForm }: Props) {
  const { currentProject } = useProjectStore();
  const projectId = currentProject?.id ?? '';
  const isCloud = !!(currentProject as any)?.is_dagster_plus;
  const { data: loaded, isLoading, isError } = useComponent(componentType, projectId);
  const componentId = componentIdFromType(componentType);
  // The served schema with this source's corrections (labels, required-unless, conditional fields, defaults) applied.
  const schema = useMemo<ComponentSchemaShape>(() => {
    const raw = (loaded?.schema ?? {}) as ComponentSchemaShape;
    return { ...raw, properties: applyOverrides(componentId, (raw.properties ?? {}) as Record<string, FieldSchema>) };
  }, [loaded, componentId]);
  const props = (schema.properties ?? {}) as Record<string, FieldSchema>;
  const groups = useMemo(() => groupFields(schema), [schema]);
  const sourceName = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

  const hasDestination = !!props.destination;
  const hasPartitions = !!props.partition_type;
  const steps: StepId[] = ['connect', ...(hasDestination ? ['destination' as const] : []), ...(hasPartitions ? ['partitions' as const] : []), 'review'];

  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState<WizardState>(() => ({
    assetName: defaultAssetName(componentType),
    values: {},
    destination: { kind: '', credentialMode: 'env', envName: '', fieldValues: {}, datasetName: '', bucketUrl: '', athenaQueryResultBucket: '', persistOnly: false },
    partitions: NO_PARTITIONS,
  }));
  const [showOptional, setShowOptional] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showYaml, setShowYaml] = useState(false);

  const setValue = (name: string, value: unknown) => setState((s) => ({ ...s, values: { ...s.values, [name]: value } }));
  const setDest = (patch: Partial<WizardState['destination']>) => setState((s) => ({ ...s, destination: { ...s.destination, ...patch } }));

  const attributes = useMemo(() => buildAttributes(schema, state), [schema, state]);
  const envNames = useMemo(() => referencedEnvVars(schema, attributes), [schema, attributes]);
  const { data: envVars } = useProjectEnvVars(projectId);

  // What's still missing, by rule (required, required-unless, visible-when). A raw secret whose env-var counterpart is
  // shown instead is never asked for directly.
  const missingNames = missingRequiredNames(schema, attributes).filter((n) => !(isSecretValueField(n, props[n]) && envVarCounterpart(n, props)));
  const missingOnConnect = groups.connect.filter((n) => missingNames.includes(n)).map((n) => labelFor(n, props[n]));
  const assetNameOk = /^[a-z_][a-z0-9_]*$/.test(state.assetName);
  const fileSource = FILE_SOURCES.has(componentId);

  const current = steps[stepIndex];
  const destRule = props.destination_credentials_url?.['x-dagster-destination-fields'];
  const destOption: DestinationOption | undefined = state.destination.kind ? destRule?.options?.[state.destination.kind] : undefined;

  const stepProblem = (id: StepId): string | null => {
    if (id === 'connect') {
      if (!assetNameOk) return 'Give the asset a name using lowercase letters, digits and underscores.';
      if (missingOnConnect.length) return `Still needed: ${missingOnConnect.join(', ')}`;
    }
    if (id === 'destination' && state.destination.kind) {
      const d = state.destination;
      if (d.credentialMode === 'env' && !d.envName) return 'Choose the environment variable that holds the connection string.';
      if (d.credentialMode === 'fields' && destOption) {
        const missing = missingDestinationFields(destOption, d.fieldValues[d.kind] ?? {});
        if (destOption.credential_format === 'json_blob' && !d.fieldValues[d.kind]?.__json) return 'Paste the credentials.';
        if (missing.length && destOption.credential_format !== 'json_blob') return `Still needed: ${missing.join(', ')}`;
      }
      if (d.kind === 'filesystem' && !d.bucketUrl) return 'A bucket or path URL is needed for filesystem storage.';
    }
    if (id === 'partitions') return partitionProblem(state.partitions);
    if (id === 'review') {
      const missing = missingNames.filter((n) => !groups.connect.includes(n)).map((n) => labelFor(n, props[n]));
      if (missing.length) return `Still needed: ${missing.join(', ')}`;
    }
    return null;
  };
  const problem = stepProblem(current);

  const save = async () => {
    if (!currentProject) return;
    setSaving(true);
    try {
      const component: ComponentInstance = {
        id: `comp-${Date.now()}`,
        component_type: componentType,
        type: componentType,
        label: loaded?.name ?? state.assetName,
        description: typeof attributes.description === 'string' ? attributes.description : undefined,
        attributes,
        is_asset_factory: false,
      } as ComponentInstance;
      await onSave(component);
    } finally {
      setSaving(false);
    }
  };

  const renderFields = (names: string[]) =>
    names.filter((n) => isVisible(props, attributes, n)).map((name) => {
      const f = props[name];
      return (
        <SchemaField
          key={name}
          name={name}
          field={f}
          value={state.values[name]}
          onChange={(v) => setValue(name, v)}
          required={isRequired(schema, attributes, name)}
          projectId={projectId}
          sourceName={sourceName}
          canCreateEnv={!isCloud}
          allProps={props}
        />
      );
    });

  // ── Steps ──────────────────────────────────────────────────────────────────────────────────────────────────
  // A raw secret field whose env-var counterpart exists is replaced by that counterpart, so it isn't listed at all.
  const shown = groups.connect.filter((n) => !(isSecretValueField(n, props[n]) && envVarCounterpart(n, props)));
  const { primary: connectRequired, optional: connectOptional } = splitConnectFields(schema, attributes, shown);

  const connectStep = (
    <div className="space-y-5">
      <FieldShell label="Asset name" required description="What this data is called in the catalog and in downstream code. Lowercase letters, digits and underscores.">
        <input
          className={inputClass}
          value={state.assetName}
          onChange={(e) => setState((s) => ({ ...s, assetName: sanitizeAssetName(e.target.value) }))}
        />
      </FieldShell>
      {renderFields(connectRequired)}
      {connectOptional.length > 0 && (
        <Collapsible open={showOptional} onToggle={() => setShowOptional((v) => !v)} label={`Optional settings (${connectOptional.length})`}>
          <div className="space-y-5">{renderFields(connectOptional)}</div>
        </Collapsible>
      )}
    </div>
  );

  const destinationStep = (
    <div className="space-y-5">
      <FieldShell label="Where should the data go?" description="Pick a warehouse, database or storage to load into. Leave it on “Keep in memory” to hand the data to the next asset as a DataFrame.">
        <select
          className={inputClass}
          value={state.destination.kind}
          onChange={(e) => setDest({ kind: e.target.value })}
        >
          <option value="">Keep in memory (DataFrame for the next asset)</option>
          {(props.destination?.enum ?? Object.keys(destRule?.options ?? {})).map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </FieldShell>

      {state.destination.kind && (
        <>
          <div className="rounded-md border border-gray-200 p-4">
            <div className="mb-3 flex gap-1 rounded-md bg-gray-100 p-1 text-sm">
              {(['env', 'fields'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setDest({ credentialMode: mode })}
                  className={`flex-1 rounded px-3 py-1.5 ${state.destination.credentialMode === mode ? 'bg-white font-medium shadow-sm' : 'text-gray-600'}`}
                >
                  {mode === 'env' ? 'Use an environment variable' : 'Enter credentials'}
                </button>
              ))}
            </div>

            {state.destination.credentialMode === 'env' ? (
              <FieldShell label="Connection string variable" required description={`An environment variable holding the ${state.destination.kind} connection string.`}>
                <EnvVarPicker
                  projectId={projectId}
                  value={state.destination.envName}
                  onChange={(name) => setDest({ envName: name })}
                  suggestion={suggestEnvName(`${state.destination.kind}_destination_url`, '')}
                  canCreate={!isCloud}
                />
              </FieldShell>
            ) : destOption ? (
              <DestinationFields option={destOption} values={state.destination.fieldValues[state.destination.kind] ?? {}} onChange={(v) => setDest({ fieldValues: { ...state.destination.fieldValues, [state.destination.kind]: v } })} />
            ) : (
              <p className="text-sm text-gray-500">No guided fields for this destination. Use an environment variable instead.</p>
            )}
            {state.destination.credentialMode === 'fields' && (
              <p className="mt-3 flex items-start gap-1.5 text-xs text-amber-700">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Credentials entered here are written into the component's YAML as a connection string. An environment variable keeps the secret out of the file.
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            {props.dataset_name && (
              <FieldShell label="Dataset / schema" description="Where the tables are created. Defaults to the asset name.">
                <input className={inputClass} value={state.destination.datasetName} onChange={(e) => setDest({ datasetName: e.target.value })} />
              </FieldShell>
            )}
            {props.bucket_url && ['filesystem', 'databricks', 'athena'].includes(state.destination.kind) && (
              <FieldShell label="Bucket / path URL" required={state.destination.kind === 'filesystem'} description="e.g. s3://my-bucket/raw. Also the staging area for Databricks and Athena.">
                <input className={inputClass} value={state.destination.bucketUrl} onChange={(e) => setDest({ bucketUrl: e.target.value })} />
              </FieldShell>
            )}
            {props.athena_query_result_bucket && state.destination.kind === 'athena' && (
              <FieldShell label="Athena query results bucket">
                <input className={inputClass} value={state.destination.athenaQueryResultBucket} onChange={(e) => setDest({ athenaQueryResultBucket: e.target.value })} />
              </FieldShell>
            )}
          </div>
          {props.persist_only && !fileSource && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 h-4 w-4" checked={state.destination.persistOnly} onChange={(e) => setDest({ persistOnly: e.target.checked })} />
              <span>
                <span className="font-medium text-gray-800">Only write to the destination</span>
                <span className="block text-xs text-gray-500">Skip reading the data back as a DataFrame afterwards. Faster; downstream assets then read from the destination.</span>
              </span>
            </label>
          )}
        </>
      )}
    </div>
  );

  const p = state.partitions;
  const partitionsStep = (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">Partitions let you load and re-run one slice at a time, such as a single day, instead of everything.</p>
      <div className="grid grid-cols-2 gap-2">
        {PARTITION_KINDS.map((k) => (
          <button
            key={k.value}
            type="button"
            onClick={() => setState((s) => ({ ...s, partitions: { ...s.partitions, type: k.value } }))}
            className={`rounded-md border p-3 text-left ${p.type === k.value ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}
          >
            <div className="text-sm font-medium text-gray-900">{k.label}</div>
            <div className="text-xs text-gray-500">{k.hint}</div>
          </button>
        ))}
      </div>
      {isTimePartition(p.type) && (
        <FieldShell label="First partition starts" required description="The earliest date you can load or backfill.">
          <input type="date" className={inputClass} value={p.start} onChange={(e) => setState((s) => ({ ...s, partitions: { ...s.partitions, start: e.target.value } }))} />
        </FieldShell>
      )}
      {p.type === 'static' && (
        <FieldShell label="Partition values" required description="Comma-separated, e.g. us, eu, apac.">
          <input className={inputClass} value={p.values} onChange={(e) => setState((s) => ({ ...s, partitions: { ...s.partitions, values: e.target.value } }))} />
        </FieldShell>
      )}
      {p.type === 'dynamic' && (
        <FieldShell label="Partition set name" required description="Partitions are added to this set over time, from a sensor or by hand.">
          <input className={inputClass} value={p.dynamicName} onChange={(e) => setState((s) => ({ ...s, partitions: { ...s.partitions, dynamicName: sanitizeAssetName(e.target.value) } }))} />
        </FieldShell>
      )}
    </div>
  );

  const yamlText = useMemo(() => yaml.dump({ type: componentType, attributes }, { lineWidth: 100, noRefs: true }), [componentType, attributes]);
  const reviewStep = (
    <div className="space-y-5">
      <dl className="divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
        <Row label="Source">{loaded?.name?.replace(/Component$/, '') ?? componentType}</Row>
        <Row label="Asset"><code>{state.assetName}</code></Row>
        {hasDestination && <Row label="Destination">{state.destination.kind || 'Kept in memory'}{state.destination.datasetName ? ` · ${state.destination.datasetName}` : ''}</Row>}
        {hasPartitions && <Row label="Partitions">{PARTITION_KINDS.find((k) => k.value === p.type)?.label ?? 'None'}{p.start ? ` from ${p.start}` : ''}</Row>}
      </dl>

      <div>
        <h4 className="mb-2 text-sm font-semibold text-gray-900">Environment variables</h4>
        {envNames.length === 0 ? (
          <p className="text-sm text-gray-500">This ingestion doesn't reference any environment variables.</p>
        ) : (
          <ul className="space-y-2">
            {envNames.map((n) => (
              <EnvStatus key={n} name={n} defined={!!envVars?.some((v) => v.key === n)} projectId={projectId} canCreate={!isCloud} />
            ))}
          </ul>
        )}
      </div>

      {groups.assetDetails.length > 0 && (
        <Collapsible open={showAdvanced} onToggle={() => setShowAdvanced((v) => !v)} label="Asset details and advanced settings">
          <div className="space-y-5">{renderFields([...groups.assetDetails, ...groups.advanced])}</div>
        </Collapsible>
      )}

      <Collapsible open={showYaml} onToggle={() => setShowYaml((v) => !v)} label="Preview YAML">
        <pre className="max-h-56 overflow-auto rounded-md bg-gray-900 p-3 text-xs text-gray-100">{yamlText}</pre>
      </Collapsible>
    </div>
  );

  const body: Record<StepId, React.ReactNode> = { connect: connectStep, destination: destinationStep, partitions: partitionsStep, review: reviewStep };
  const last = stepIndex === steps.length - 1;

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex h-[85vh] max-h-[760px] w-[760px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-start justify-between border-b border-gray-200 px-6 py-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-gray-900">
                Add {loaded?.name?.replace(/Component$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2') ?? 'ingestion'}
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 text-sm text-gray-500">
                {typeof loaded?.description === 'string' && loaded.description !== 'None' ? loaded.description.split('\n')[0] : 'Set up where the data comes from and where it goes.'}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button className="rounded-lg p-2 hover:bg-gray-100" aria-label="Close"><X className="h-5 w-5 text-gray-500" /></button>
            </Dialog.Close>
          </div>

          <ol className="flex items-center gap-2 border-b border-gray-100 px-6 py-3 text-sm">
            {steps.map((id, i) => (
              <li key={id} className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={i > stepIndex}
                  onClick={() => setStepIndex(i)}
                  className={`flex items-center gap-1.5 ${i === stepIndex ? 'font-semibold text-blue-700' : i < stepIndex ? 'text-gray-700 hover:underline' : 'text-gray-400'}`}
                >
                  <span className={`flex h-5 w-5 items-center justify-center rounded-full text-xs ${i < stepIndex ? 'bg-emerald-500 text-white' : i === stepIndex ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-600'}`}>
                    {i < stepIndex ? <Check className="h-3 w-3" /> : i + 1}
                  </span>
                  {STEP_LABEL[id]}
                </button>
                {i < steps.length - 1 && <ChevronRight className="h-4 w-4 text-gray-300" />}
              </li>
            ))}
          </ol>

          <div className="flex-1 overflow-y-auto px-6 py-5">
            {isLoading ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading the source's settings…</div>
            ) : isError || !loaded ? (
              <div className="space-y-3 text-sm text-gray-700">
                <p>Couldn't load this source's settings, so the guided setup isn't available.</p>
                <button className="text-blue-600 hover:underline" onClick={() => onUseFullForm(componentType)}>Open the full configuration form instead</button>
              </div>
            ) : body[current]}
          </div>

          <div className="flex items-center justify-between border-t border-gray-200 px-6 py-3">
            <button type="button" className="text-xs text-gray-500 hover:underline" onClick={() => onUseFullForm(componentType)}>
              Use the full form
            </button>
            <div className="flex items-center gap-3">
              {problem && <span className="max-w-[320px] truncate text-xs text-amber-700" title={problem}>{problem}</span>}
              {stepIndex > 0 && (
                <button type="button" onClick={() => setStepIndex(stepIndex - 1)} className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-3 py-2 text-sm hover:bg-gray-50">
                  <ArrowLeft className="h-4 w-4" /> Back
                </button>
              )}
              {last ? (
                <button type="button" disabled={!!problem || saving} onClick={save} className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />} Add ingestion
                </button>
              ) : (
                <button type="button" disabled={!!problem || isLoading || !loaded} onClick={() => setStepIndex(stepIndex + 1)} className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  Next <ArrowRight className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4 px-4 py-2.5">
      <dt className="w-28 shrink-0 text-gray-500">{label}</dt>
      <dd className="text-gray-900">{children}</dd>
    </div>
  );
}

function Collapsible({ open, onToggle, label, children }: { open: boolean; onToggle: () => void; label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-gray-200">
      <button type="button" onClick={onToggle} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-sm font-medium text-gray-700 hover:bg-gray-50">
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {label}
      </button>
      {open && <div className="border-t border-gray-100 p-3">{children}</div>}
    </div>
  );
}

function EnvStatus({ name, defined, projectId, canCreate }: { name: string; defined: boolean; projectId: string; canCreate: boolean }) {
  const [creating, setCreating] = useState(false);
  return (
    <li className="rounded-md border border-gray-200 px-3 py-2 text-sm">
      <div className="flex items-center justify-between">
        <code className="text-gray-900">{name}</code>
        {defined ? (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-700"><Check className="h-3.5 w-3.5" /> Defined</span>
        ) : canCreate && !creating ? (
          <button type="button" className="text-xs font-medium text-blue-600 hover:underline" onClick={() => setCreating(true)}>Not defined — create it</button>
        ) : !defined ? (
          <span className="inline-flex items-center gap-1 text-xs text-amber-700"><AlertTriangle className="h-3.5 w-3.5" /> Not defined</span>
        ) : null}
      </div>
      {creating && !defined && <CreateEnvVarForm projectId={projectId} initialName={name} onCreated={() => setCreating(false)} onCancel={() => setCreating(false)} />}
    </li>
  );
}

function DestinationFields({ option, values, onChange }: { option: DestinationOption; values: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  if (option.credential_format === 'json_blob') {
    return (
      <FieldShell label="Credentials" required description={option.description ?? 'Paste the service account JSON.'}>
        <textarea className={`${inputClass} font-mono`} rows={5} value={values.__json ?? ''} placeholder={option.placeholder} onChange={(e) => onChange({ ...values, __json: e.target.value })} />
      </FieldShell>
    );
  }
  const preview = assembleDestinationUrl(option, values).replace(/(:\/\/[^:]*:)[^@]*@/, '$1•••@');
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        {(option.fields ?? []).map((f) => (
          <FieldShell key={f.name} label={f.label ?? f.name} required={f.required} description={f.description}>
            <input
              type={f.widget === 'password' ? 'password' : 'text'}
              autoComplete="off"
              className={inputClass}
              value={values[f.name] ?? ''}
              placeholder={f.default}
              onChange={(e) => onChange({ ...values, [f.name]: e.target.value })}
            />
          </FieldShell>
        ))}
      </div>
      <p className="break-all rounded bg-gray-50 px-2 py-1.5 font-mono text-xs text-gray-600">{preview}</p>
    </div>
  );
}
