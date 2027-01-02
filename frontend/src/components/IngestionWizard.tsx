import { addTitle } from '@/lib/componentGroups';
import { useMemo, useState } from 'react';
import yaml from 'js-yaml';
import { AlertTriangle, Check, Sparkles } from 'lucide-react';
import { useComponent } from '@/hooks/useComponentRegistry';
import { useProjectStore } from '@/hooks/useProject';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { assetNameFromPath, displayNameFor } from '@/lib/componentDisplayNames';
import type { ComponentInstance, ComponentSchema } from '@/types';
import { SavedKeyField } from './SavedKeyField';
import { KeyFromPlus } from './KeyFromPlus';
import { keyLabel } from '@/lib/savedKeys';
import { CreateEnvVarForm, EnvVarPicker, useProjectEnvVars } from './ingestion-wizard/EnvVarPicker';
import { FieldShell, SchemaField } from './ingestion-wizard/SchemaField';
import { Collapsible, Row, WizardShell } from './ingestion-wizard/WizardShell';
import { FilePeek, type ReadAs } from './ingestion-wizard/FilePeek';
import { PathPickerButton } from './PathPickerButton';
import { ATHENA_DESTINATIONS, FILE_TYPES, BUCKET_DESTINATIONS, DEFAULT_DESTINATION_RULE, DESTINATION_ENUM, DESTINATION_LABELS } from '@/lib/ingestionDestinations';
import { packagesPending } from '@/lib/installViaCli';
import { FILE_SOURCES, componentIdFromType } from '@/lib/ingestionSources';
import {
  PARTITION_KINDS, NO_PARTITIONS, applyPrefill, type IngestionPrefill, assembleDestinationUrl, buildAttributes, defaultAssetName, envVarCounterpart,
  fieldsReplacedBy, groupFields, isRequired, isResourceField, projectResources, isEnvVarNameField, isSecretValueField, isTimePartition, isVisible, isWhatItReads, labelFor, missingDestinationFields, missingRequiredNames, partitionProblem, splitConnectFields,
  newSecret, nothingToRead, referencedEnvVars, sanitizeAssetName, suggestEnvName, typingAssetName, type ComponentSchemaShape, type DestinationOption,
  type FieldSchema, type WizardState,
} from '@/lib/ingestionWizardFlow';

type Props = {
  componentType: string;
  onClose: () => void;
  /** Same handler the full configuration form uses, so saving behaves identically. */
  onSave: (component: ComponentInstance) => void | Promise<void>;
  /** Escape hatch to the full schema-driven form. */
  onUseFullForm: (componentType: string) => void;
  /** Starting values from describe-to-fill. Credentials are never part of it. */
  prefill?: IngestionPrefill | null;
  /** For a project on Dagster+: the library's own fields, as nothing is installed here. Saving makes a draft. */
  deployed?: ComponentSchema;
};

type StepId = 'connect' | 'destination' | 'partitions' | 'review';
const STEP_LABEL: Record<StepId, string> = { connect: 'Connect', destination: 'Destination', partitions: 'Partitions', review: 'Review' };
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

export function IngestionWizard({ componentType, onClose, onSave, onUseFullForm, prefill, deployed }: Props) {
  const { currentProject } = useProjectStore();
  const projectId = currentProject?.id ?? '';
  // The sandbox takes its keys from this computer.
  const isCloud = !!currentProject?.is_dagster_plus && !deployed;
  const local = useComponent(deployed ? '' : componentType, projectId);
  const loaded = deployed ?? local.data;
  const isLoading = !deployed && local.isLoading, isError = !deployed && local.isError;
  const componentId = componentIdFromType(componentType);
  // The served schema: field rules (required-unless, conditional fields, saved-connection types) come from schema.json.
  const schema = (loaded?.schema ?? {}) as ComponentSchemaShape;
  const props = (schema.properties ?? {}) as Record<string, FieldSchema>;
  const groups = useMemo(() => groupFields(schema), [schema]);
  const sourceName = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

  const { advanced } = useSimpleMode();
  const hasDestination = !!props.destination;
  // Partitions are a power-user idea; in Simple mode the step is skipped (no partitions) unless Advanced is on.
  const hasPartitions = !!props.partition_type && advanced;
  const steps: StepId[] = ['connect', ...(hasDestination ? ['destination' as const] : []), ...(hasPartitions ? ['partitions' as const] : []), 'review'];

  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  // The name the person picked this source by ("CSV File"), when Add data recorded one.
  const pickedName = displayNameFor(componentType);
  const friendlyDefault = pickedName ? sanitizeAssetName(pickedName.replace(/\(.*\)/, '').toLowerCase().replace(/[^a-z0-9]+/g, '_')) : '';
  const [state, setState] = useState<WizardState>(() => ({
    assetName: friendlyDefault || defaultAssetName(componentType),
    values: {},
    destination: { kind: '', credentialMode: 'env', envName: '', fieldValues: {}, datasetName: '', bucketUrl: '', athenaQueryResultBucket: '', persistOnly: false },
    partitions: NO_PARTITIONS,
  }));
  const [showOptional, setShowOptional] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showYaml, setShowYaml] = useState(false);

  // Picking a file names the data after it ("sales.csv" -> "sales") while the name is still one Designer gave. Typing a path
  // gives a new one with every letter, so the one from the path before counts as given too.
  const setValue = (name: string, value: unknown) =>
    setState((s) => {
      const given = friendlyDefault || defaultAssetName(componentType);
      const untouched = [given, defaultAssetName(componentType), assetNameFromPath(s.values[name])].includes(s.assetName);
      const rename = /(^|_)(file_)?path$/.test(name) && untouched;
      return { ...s, values: { ...s.values, [name]: value }, ...(rename ? { assetName: assetNameFromPath(value) || given } : {}) };
    });
  // How a file has to be read, as found by looking at it. What somebody chose stays; what the file before needed goes.
  const [found, setFound] = useState<ReadAs>({});
  const ownSetting = (k: keyof ReadAs) => (state.values[k] && state.values[k] !== found[k] ? String(state.values[k]) : undefined);
  const setReadAs = (next: ReadAs) => {
    setState((s) => {
      const values = { ...s.values };
      for (const k of ['delimiter', 'encoding'] as const) {
        if (values[k] && values[k] !== found[k]) continue;
        if (next[k]) values[k] = next[k]; else delete values[k];
      }
      return { ...s, values };
    });
    setFound(next);
  };
  const setDest = (patch: Partial<WizardState['destination']>) => setState((s) => ({ ...s, destination: { ...s.destination, ...patch } }));

  // Credentials the source needs start on the recommended choice, a variable with a suggested name.
  const [seeded, setSeeded] = useState(false);
  if (loaded && !seeded) {
    const seed: Record<string, unknown> = {};
    for (const n of Object.keys(props)) {
      if (isSecretValueField(n, props[n]) && !envVarCounterpart(n, props) && isRequired(schema, {}, n)) seed[n] = newSecret(n, sourceName);
    }
    setSeeded(true);
    setState((s) => {
      const filled = applyPrefill(schema, s, prefill);
      return { ...filled, values: { ...seed, ...filled.values } };
    });
  }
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
  const destRule = props.destination_credentials_url?.['x-dagster-destination-fields'] ?? DEFAULT_DESTINATION_RULE;
  const destinations = props.destination?.enum?.length ? props.destination.enum : DESTINATION_ENUM;
  const destOption: DestinationOption | undefined = state.destination.kind ? destRule.options?.[state.destination.kind] : undefined;

  const stepProblem = (id: StepId): string | null => {
    if (id === 'connect') {
      if (!assetNameOk) return 'Give the asset a name using lowercase letters, digits and underscores.';
      if (missingOnConnect.length) return `Still needed: ${missingOnConnect.join(', ')}`;
      return nothingToRead(props, attributes);
    }
    if (id === 'destination' && state.destination.kind) {
      const d = state.destination;
      if (destOption && d.credentialMode === 'env' && !d.envName) return 'Choose the environment variable that holds the connection string.';
      if (destOption && d.credentialMode === 'fields') {
        const missing = missingDestinationFields(destOption, d.fieldValues[d.kind] ?? {});
        if (destOption.credential_format === 'json_blob' && !d.fieldValues[d.kind]?.__json) return 'Paste the credentials.';
        if (missing.length && destOption.credential_format !== 'json_blob') return `Still needed: ${missing.join(', ')}`;
      }
      if (BUCKET_DESTINATIONS.has(d.kind) && !d.bucketUrl.trim()) return d.kind === 'filesystem' ? 'Choose the folder to save the files in.' : 'Enter the storage location.';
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
        // The name it was picked by ("CSV File"), so the side panel and the "Added …" message don't show a class name.
        label: pickedName ?? loaded?.name ?? state.assetName,
        description: typeof attributes.description === 'string' ? attributes.description : undefined,
        attributes,
        is_asset_factory: false,
      } as ComponentInstance;
      await onSave(component);
    } finally {
      setSaving(false);
    }
  };

  // The library describes it for programmers ("fsspec URI").
  const isFileField = (name: string) => name === 'file_path' && /fsspec/i.test(props[name]?.description ?? '');
  const renderFields = (names: string[]) =>
    names.filter((n) => isVisible(props, attributes, n)).map((name) => {
      const f = isFileField(name)
        ? { ...props[name], label: 'File', description: deployed ? 'Its address on the web or in cloud storage (https://…, s3://…, gs://… or abfss://…), or a file in the project.'
          : 'A file on this computer, or its address on the web or in cloud storage (https://…, s3://…, gs://… or abfss://…).' }
        : props[name];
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
          resources={resources}
        />
      );
    });

  // ── Steps ──────────────────────────────────────────────────────────────────────────────────────────────────
  // A raw secret field whose env-var counterpart exists is replaced by that counterpart, so it isn't listed at all.
  // A project on Dagster+ lists its own connections in the field itself.
  const resources = useMemo(() => projectResources((deployed ? [] : currentProject?.components ?? []) as any[]), [currentProject, deployed]);
  // With a saved connection chosen, the host / credential fields it replaces aren't asked for.
  const replaced = new Set(
    groups.connect.filter((n) => isResourceField(n, props[n]) && attributes[n]).flatMap((n) => fieldsReplacedBy(props, n)),
  );
  const shown = groups.connect.filter((n) => !(isSecretValueField(n, props[n]) && envVarCounterpart(n, props)) && !replaced.has(n));
  const split = splitConnectFields(schema, attributes, shown);
  // With no saved connection in the project there is nothing to choose, so that field isn't the first thing to ask.
  // A file on the web needs none either.
  const inCloud = /^(s3|gs|gcs|abfss?|az|adl):/i.test(String(attributes.file_path ?? ''));
  const unused = (n: string) => (componentId === 'file_ingestion' ? !inCloud : !deployed && !resources.length) && isResourceField(n, props[n]) && !attributes[n] && !isRequired(schema, attributes, n);
  const connectRequired = split.primary.filter((n) => !unused(n));
  // Not every service insists on one, so this is said and doesn't stop anybody.
  const noKey = connectRequired.filter((n) => isEnvVarNameField(n, props[n]) && !attributes[n]);
  const connectOptional = [...split.primary.filter(unused), ...split.optional];

  const connectStep = (
    <div className="space-y-5">
      {prefill?.summary && (
        <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
          <p className="flex items-start gap-2"><Sparkles className="mt-0.5 h-4 w-4 shrink-0" /> <span><span className="font-medium">Filled in from your description:</span> {prefill.summary}</span></p>
          {(prefill.assumptions?.length ?? 0) > 0 && (
            <ul className="mt-1.5 list-disc pl-10 text-xs text-blue-800">{prefill.assumptions!.map((a) => <li key={a}>{a}</li>)}</ul>
          )}
          <p className="mt-1.5 pl-6 text-xs text-blue-800">Check each value below. Credentials are never filled in; you'll choose a variable for them.</p>
        </div>
      )}
      {/* The file names the data, so it comes first. */}
      {renderFields(connectRequired.filter(isWhatItReads))}
      {componentId === 'file_ingestion' && !deployed && !isCloud && typeof state.values.file_path === 'string' && (
        <FilePeek projectId={projectId} path={state.values.file_path} onReadAs={setReadAs}
          delimiter={ownSetting('delimiter')} encoding={ownSetting('encoding')} />
      )}
      <FieldShell label="Name" required description="What to call this data. You'll see it on the canvas and use it in later steps. Lowercase letters, numbers and underscores.">
        <input
          className={inputClass}
          value={state.assetName}
          onChange={(e) => setState((s) => ({ ...s, assetName: typingAssetName(e.target.value) }))}
          onBlur={() => setState((s) => ({ ...s, assetName: sanitizeAssetName(s.assetName) }))}
        />
      </FieldShell>
      {renderFields(connectRequired.filter((n) => !isWhatItReads(n)))}
      {connectOptional.length > 0 && (
        <Collapsible open={showOptional} onToggle={() => setShowOptional((v) => !v)} label={`Optional settings (${connectOptional.length})`}>
          <div className="space-y-5">{renderFields(connectOptional)}</div>
        </Collapsible>
      )}
    </div>
  );

  const pickDestination = (kind: string) =>
    setDest({ kind, envName: state.destination.envName || (kind ? suggestEnvName(`${kind}_destination_url`, '') : '') });
  const destLabel = (d: string) => DESTINATION_LABELS[d] ?? d;
  const dk = state.destination.kind;

  const destinationStep = (
    <div className="space-y-6">
      <div>
        <h4 className="text-sm font-semibold text-gray-900">Where should the data go?</h4>
        <p className="mb-3 text-xs text-gray-500">Save it as files, load it into a database, or just hand it to the next step.</p>
        <div className="flex flex-wrap gap-2">
          {[{ value: '', label: 'Straight to the next step' }, ...destinations.map((d) => ({ value: d, label: destLabel(d) }))].map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => pickDestination(o.value)}
              className={`rounded-full border px-3.5 py-1.5 text-sm ${dk === o.value ? 'border-blue-500 bg-blue-50 font-medium text-blue-700' : 'border-gray-300 text-gray-700 hover:border-gray-400'}`}
            >
              {o.label}
            </button>
          ))}
        </div>
        {!dk && (
          <p className="mt-3 rounded-md bg-gray-50 p-3 text-xs text-gray-600">
            The steps you add after this one can use the data right away. Pick a database or a folder instead to also keep a copy there.
          </p>
        )}
      </div>

      {dk && (
        <>
          <div className="space-y-4">
            <h4 className="text-sm font-semibold text-gray-900">{dk === 'filesystem' ? 'Where to save the files' : `Where in ${destLabel(dk)}`}</h4>
            <FieldShell label={dk === 'filesystem' ? 'Subfolder' : 'Dataset or schema name'} description={`Defaults to the asset name${state.assetName ? ` (${state.assetName})` : ''}.`}>
              <input className={inputClass} value={state.destination.datasetName} placeholder={state.assetName} onChange={(e) => setDest({ datasetName: e.target.value })} />
            </FieldShell>
            {dk === 'filesystem' && (
              <FieldShell label="Folder" required description={`${deployed ? 'A folder in cloud storage' : 'A folder on this computer, or a cloud one'} (s3://…, gs://… or az://…). Each table gets its own folder inside it.`}>
                <div className="flex items-center gap-2">
                  <input className={inputClass} value={state.destination.bucketUrl} placeholder={deployed ? 's3://my-bucket/reports' : 'C:/Reports or s3://my-bucket/reports'} onChange={(e) => setDest({ bucketUrl: e.target.value })} />
                  {!deployed && <PathPickerButton mode="directory" title="Folder to save the files in" onPicked={(p) => setDest({ bucketUrl: p })} />}
                </div>
              </FieldShell>
            )}
            {dk === 'filesystem' && props.destination_file_format && (
              <FieldShell label="File type">
                <select className={inputClass} value={state.destination.fileType || 'csv'} onChange={(e) => setDest({ fileType: e.target.value })}>
                  {FILE_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </FieldShell>
            )}
            {BUCKET_DESTINATIONS.has(dk) && dk !== 'filesystem' && (
              <FieldShell label="Storage location" required description="s3://…, gs://…, az://… or a local path.">
                <input className={inputClass} value={state.destination.bucketUrl} placeholder="s3://my-bucket/path" onChange={(e) => setDest({ bucketUrl: e.target.value })} />
              </FieldShell>
            )}
            {ATHENA_DESTINATIONS.has(dk) && (
              <FieldShell label="Athena query results location" description="Optional. Athena manages it if left empty.">
                <input className={inputClass} value={state.destination.athenaQueryResultBucket} placeholder="s3://my-query-results/" onChange={(e) => setDest({ athenaQueryResultBucket: e.target.value })} />
              </FieldShell>
            )}
            {props.persist_only && !fileSource && dk !== 'filesystem' && (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5 h-4 w-4" checked={state.destination.persistOnly} onChange={(e) => setDest({ persistOnly: e.target.checked })} />
                <span>
                  <span className="font-medium text-gray-800">Load straight into the destination (recommended)</span>
                  <span className="block text-xs text-gray-500">Skip reading the data back as a DataFrame afterwards. Faster; downstream assets then read from the destination.</span>
                </span>
              </label>
            )}
          </div>

          <div className="space-y-3">
            <h4 className="text-sm font-semibold text-gray-900">Credentials</h4>
            {destOption ? (
              <>
                {/* A pull request never holds a password. */}
                {!deployed && <div className="space-y-2">
                  {([
                    ['env', 'Paste its connection address', 'recommended, kept out of the step itself'],
                    ['fields', 'Fill in the details one by one', 'saved in the step, readable by anyone with the project'],
                  ] as const).map(([mode, label, hint]) => (
                    <label key={mode} className="flex cursor-pointer items-start gap-2 text-sm">
                      <input type="radio" className="mt-1" checked={state.destination.credentialMode === mode} onChange={() => setDest({ credentialMode: mode })} />
                      <span>{label} <span className="text-xs text-gray-500">({hint})</span></span>
                    </label>
                  ))}
                </div>}
                {state.destination.credentialMode === 'env' ? (
                  <FieldShell label="Connection address" required>
                    {!isCloud ? <SavedKeyField canPaste={!deployed} projectId={projectId} componentType={dk} field={`${dk}_destination_url`} value={state.destination.envName} onChange={(name) => setDest({ envName: name })} /> : <EnvVarPicker
                      projectId={projectId}
                      value={state.destination.envName}
                      onChange={(name) => setDest({ envName: name })}
                      suggestion={suggestEnvName(`${dk}_destination_url`, '')}
                      canCreate={false}
                    />}
                  </FieldShell>
                ) : (
                  <DestinationFields option={destOption} values={state.destination.fieldValues[dk] ?? {}} onChange={(v) => setDest({ fieldValues: { ...state.destination.fieldValues, [dk]: v } })} />
                )}
                {state.destination.credentialMode === 'fields' && (
                  <p className="flex items-start gap-1.5 text-xs text-amber-700">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    These details, the password too, are saved as readable text in the project. Pasting the connection address keeps them out.
                  </p>
                )}
              </>
            ) : (
              <p className="rounded-md bg-gray-50 p-3 text-xs text-gray-600">
                {dk === 'filesystem' ? "A folder on this computer needs none. A cloud folder" : destLabel(dk)} reads its login from this project's saved keys when it runs. Nothing to enter here.
              </p>
            )}
          </div>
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
          <input className={inputClass} value={p.dynamicName} onChange={(e) => setState((s) => ({ ...s, partitions: { ...s.partitions, dynamicName: typingAssetName(e.target.value) } }))} onBlur={() => setState((s) => ({ ...s, partitions: { ...s.partitions, dynamicName: sanitizeAssetName(s.partitions.dynamicName) } }))} />
        </FieldShell>
      )}
    </div>
  );

  const yamlText = useMemo(() => yaml.dump({ type: componentType, attributes }, { lineWidth: 100, noRefs: true }), [componentType, attributes]);
  const reviewStep = (
    <div className="space-y-5">
      <dl className="divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
        <Row label="Source">{pickedName ?? loaded?.name?.replace(/Component$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2') ?? componentType}</Row>
        <Row label="Name"><code>{state.assetName}</code></Row>
        {/* What was filled in on the first step (the file, the query, the URL...) -- the thing worth confirming. */}
        {groups.connect
          .filter((n) => state.values[n] !== undefined && state.values[n] !== '' && state.values[n] !== null && typeof state.values[n] !== 'object')
          .slice(0, 6)
          .map((n) => (
            <Row key={n} label={isFileField(n) ? 'File' : isEnvVarNameField(n, props[n]) ? keyLabel(labelFor(n, props[n])) : labelFor(n, props[n])}>
              <span className="break-all">{isSecretValueField(n, props[n]) ? '••••••' : isEnvVarNameField(n, props[n]) ? `Saved as ${String(state.values[n])}` : String(state.values[n])}</span>
            </Row>
          ))}
        {hasDestination && <Row label="Destination">{state.destination.kind ? destLabel(state.destination.kind) : 'Straight to the next step'}{state.destination.datasetName ? ` · ${state.destination.datasetName}` : ''}</Row>}
        {hasPartitions && <Row label="Split by">{PARTITION_KINDS.find((k) => k.value === p.type)?.label ?? 'None'}{p.start ? ` from ${p.start}` : ''}</Row>}
      </dl>

      {noKey.length > 0 && (
        <p className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Not filled in: {noKey.map((n) => keyLabel(labelFor(n, props[n]))).join(', ')}. You can add it to the project now, but it will probably need this before it can run. <button type="button" onClick={() => setStepIndex(steps.indexOf('connect'))} className="font-medium underline">Fill it in</button></span>
        </p>
      )}

      {/* Only when there's something to check: "doesn't reference any environment variables" was noise for a CSV. */}
      {envNames.length > 0 && !deployed && (
        <div>
          <h4 className="mb-2 text-sm font-semibold text-gray-900">Saved keys it uses</h4>
          <ul className="space-y-2">
            {envNames.map((n) => (
              <EnvStatus key={n} name={n} defined={!!envVars?.some((v) => v.key === n)} projectId={projectId} canCreate={!isCloud} />
            ))}
          </ul>
        </div>
      )}

      {groups.assetDetails.length > 0 && (
        <Collapsible open={showAdvanced} onToggle={() => setShowAdvanced((v) => !v)} label="More settings">
          <div className="space-y-5">{renderFields([...groups.assetDetails, ...groups.advanced])}</div>
        </Collapsible>
      )}

      {advanced && <Collapsible open={showYaml} onToggle={() => setShowYaml((v) => !v)} label="Preview YAML">
        <pre className="max-h-56 overflow-auto rounded-md bg-gray-900 p-3 text-xs text-gray-100">{yamlText}</pre>
      </Collapsible>}
    </div>
  );

  const body: Record<StepId, React.ReactNode> = { connect: connectStep, destination: destinationStep, partitions: partitionsStep, review: reviewStep };

  return (
    <WizardShell
      title={addTitle(pickedName ?? loaded?.name?.replace(/Component$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2') ?? 'ingestion')}
      description={advanced && typeof loaded?.description === 'string' && loaded.description !== 'None' ? loaded.description.split('\n')[0] : 'Set up where the data comes from and where it goes.'}
      steps={steps.map((id) => STEP_LABEL[id])}
      stepIndex={stepIndex}
      onStep={setStepIndex}
      loading={isLoading}
      loadingLabel="Loading the source's settings…"
      failed={isError || !loaded}
      problem={problem}
      saving={saving}
      savingLabel={packagesPending(projectId) ? "Finishing your new project's setup, then adding it. Only the first time, this can take a minute or two." : undefined}
      finishLabel={deployed ? 'Save as a draft' : 'Add to project'}
      onFinish={save}
      onClose={onClose}
      onUseFullForm={() => onUseFullForm(componentType)}
    >
      {body[current]}
    </WizardShell>
  );
}

function EnvStatus({ name, defined, projectId, canCreate }: { name: string; defined: boolean; projectId: string; canCreate: boolean }) {
  const [creating, setCreating] = useState(false);
  return (
    <li className="rounded-md border border-gray-200 px-3 py-2 text-sm">
      <div className="flex items-center justify-between">
        <code className="text-gray-900">{name}</code>
        {defined ? (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-700"><Check className="h-3.5 w-3.5" /> Saved</span>
        ) : canCreate && !creating ? (
          <button type="button" className="text-xs font-medium text-blue-600 hover:underline" onClick={() => setCreating(true)}>Not saved yet: add it</button>
        ) : !defined ? (
          <span className="inline-flex items-center gap-1 text-xs text-amber-700"><AlertTriangle className="h-3.5 w-3.5" /> Not saved yet: it can’t run without it</span>
        ) : null}
      </div>
      {canCreate && !defined && !creating && <KeyFromPlus projectId={projectId} names={[name]} />}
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
