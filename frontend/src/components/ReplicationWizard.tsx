import { useMemo, useState } from 'react';
import yaml from 'js-yaml';
import { Check } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import type { ComponentInstance } from '@/types';
import { EnvVarPicker, CreateEnvVarForm, useProjectEnvVars } from './ingestion-wizard/EnvVarPicker';
import { FieldShell } from './ingestion-wizard/SchemaField';
import { Chips, Collapsible, Row, WizardShell } from './ingestion-wizard/WizardShell';
import { sanitizeAssetName, typingAssetName } from '@/lib/ingestionWizardFlow';
import {
  DB_LABELS, DB_TYPES, DEFAULT_REPLICATION, MODES, URL_EXAMPLES, buildReplicationAttributes, connectionsProblem,
  defaultReplicationAssetName, describeReplication, modeProblem, replicationEnvVars, splitList, suggestedEndpointEnv,
  tablesProblem, type Endpoint, type ReplicationChoice,
} from '@/lib/replicationWizardFlow';

type Props = {
  componentType: string;
  onClose: () => void;
  onSave: (component: ComponentInstance) => void | Promise<void>;
  onUseFullForm: (componentType: string) => void;
};

const STEPS = ['Connections', 'Tables', 'Mode', 'Review'] as const;
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

export function ReplicationWizard({ componentType, onClose, onSave, onUseFullForm }: Props) {
  const { currentProject } = useProjectStore();
  const projectId = currentProject?.id ?? '';
  const isCloud = !!(currentProject as any)?.is_dagster_plus;
  const { data: envVars } = useProjectEnvVars(projectId);

  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [choice, setChoice] = useState<ReplicationChoice>(DEFAULT_REPLICATION);
  const [assetName, setAssetName] = useState('');
  const [assetTouched, setAssetTouched] = useState(false);
  const [details, setDetails] = useState({ groupName: '', description: '' });
  const [showDetails, setShowDetails] = useState(false);
  const [showYaml, setShowYaml] = useState(false);
  const [columnsText, setColumnsText] = useState('');
  const [keyText, setKeyText] = useState('');

  const set = (patch: Partial<ReplicationChoice>) => setChoice((c) => ({ ...c, ...patch }));
  const setEndpoint = (which: 'source' | 'target', patch: Partial<Endpoint>) => setChoice((c) => ({ ...c, [which]: { ...c[which], ...patch } }));

  // Until the person edits it, the asset is named after the target table.
  const name = assetTouched ? assetName : defaultReplicationAssetName(choice);
  const assetOk = /^[a-z_][a-z0-9_]*$/.test(name);
  const attributes = useMemo(() => buildReplicationAttributes(name, choice, details), [name, choice, details]);
  const envNames = replicationEnvVars(choice);

  const problems = [
    connectionsProblem(choice),
    tablesProblem(choice),
    modeProblem(choice),
    assetOk ? null : 'Give the asset a name using lowercase letters, digits and underscores.',
  ];

  const save = async () => {
    setSaving(true);
    try {
      await onSave({
        id: `comp-${Date.now()}`,
        component_type: componentType,
        type: componentType,
        label: 'Database replication',
        description: details.description.trim() || undefined,
        attributes,
        is_asset_factory: false,
      } as ComponentInstance);
    } finally {
      setSaving(false);
    }
  };

  const endpointCard = (which: 'source' | 'target') => {
    const e = choice[which];
    const title = which === 'source' ? 'Copy from' : 'Copy to';
    return (
      <section className="space-y-3 rounded-md border border-gray-200 p-4">
        <h4 className="text-sm font-semibold text-gray-900">{title}</h4>
        <Chips value={e.type} onChange={(type) => setEndpoint(which, { type, envName: e.envName || suggestedEndpointEnv(which, type) })} options={DB_TYPES.map((t) => ({ value: t, label: DB_LABELS[t] }))} />
        {e.type && (
          <>
            <div className="flex gap-4 text-sm">
              {([['env', 'Environment variable holding the connection URL (recommended)'], ['url', 'Enter the connection URL']] as const).map(([mode, label]) => (
                <label key={mode} className="flex cursor-pointer items-start gap-2">
                  <input type="radio" className="mt-1" checked={e.mode === mode} onChange={() => setEndpoint(which, { mode })} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {e.mode === 'env' ? (
              <EnvVarPicker projectId={projectId} value={e.envName} onChange={(envName) => setEndpoint(which, { envName })} suggestion={suggestedEndpointEnv(which, e.type)} canCreate={!isCloud} />
            ) : (
              <>
                <input className={`${inputClass} font-mono`} value={e.url} placeholder={URL_EXAMPLES[e.type] ?? 'connection URL'} onChange={(ev) => setEndpoint(which, { url: ev.target.value })} />
                <p className="text-xs text-amber-700">The URL, including any password, is written into the component's YAML. An environment variable keeps it out of the file.</p>
              </>
            )}
          </>
        )}
      </section>
    );
  };

  const connections = <div className="space-y-4">{endpointCard('source')}{endpointCard('target')}</div>;

  const tables = (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4">
        <FieldShell label="Source table" required description="table or schema.table">
          <input className={inputClass} value={choice.sourceTable} placeholder="public.orders" onChange={(e) => set({ sourceTable: e.target.value })} />
        </FieldShell>
        <FieldShell label="Target table" required description="table or schema.table. Created if it doesn't exist.">
          <input className={inputClass} value={choice.targetTable} placeholder="raw.orders" onChange={(e) => set({ targetTable: e.target.value })} />
        </FieldShell>
      </div>
      <FieldShell label="Only these columns" description="Comma-separated. Leave empty to copy every column.">
        <input className={inputClass} value={columnsText} placeholder="id, customer_id, total" onChange={(e) => { setColumnsText(e.target.value); set({ selectColumns: splitList(e.target.value) }); }} />
      </FieldShell>
      <FieldShell label="Only rows where" description="An optional SQL condition on the source, without the WHERE keyword.">
        <input className={`${inputClass} font-mono`} value={choice.whereClause} placeholder="status = 'complete'" onChange={(e) => set({ whereClause: e.target.value })} />
      </FieldShell>
    </div>
  );

  const mode = (
    <div className="space-y-4">
      <div className="space-y-2">
        {MODES.map((m) => (
          <label key={m.value} className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 ${choice.mode === m.value ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}>
            <input type="radio" className="mt-1" checked={choice.mode === m.value} onChange={() => set({ mode: m.value })} />
            <span>
              <span className="block text-sm font-medium text-gray-900">{m.label}</span>
              <span className="block text-xs text-gray-500">{m.description}</span>
            </span>
          </label>
        ))}
      </div>
      {choice.mode === 'incremental' && (
        <div className="grid grid-cols-2 gap-4">
          <FieldShell label="Column that increases over time" required description="Only rows with a larger value than the last load are copied.">
            <input className={inputClass} value={choice.incrementalColumn} placeholder="updated_at" onChange={(e) => set({ incrementalColumn: e.target.value })} />
          </FieldShell>
          <FieldShell label="Primary key" description="Optional. With a key, changed rows are updated instead of added again.">
            <input className={inputClass} value={keyText} placeholder="id" onChange={(e) => { setKeyText(e.target.value); set({ primaryKey: splitList(e.target.value) }); }} />
          </FieldShell>
        </div>
      )}
    </div>
  );

  const review = (
    <div className="space-y-5">
      <FieldShell label="Asset name" required description="How the copy appears in the catalog.">
        <input className={inputClass} value={name} onChange={(e) => { setAssetTouched(true); setAssetName(typingAssetName(e.target.value)); }} onBlur={() => setAssetName((n) => sanitizeAssetName(n))} />
      </FieldShell>
      <dl className="divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
        <Row label="Copies">{describeReplication(choice)}</Row>
        <Row label="Mode">{MODES.find((m) => m.value === choice.mode)?.label}{choice.mode === 'incremental' ? ` on ${choice.incrementalColumn}` : ''}</Row>
        {choice.selectColumns.length > 0 && <Row label="Columns">{choice.selectColumns.join(', ')}</Row>}
        {choice.whereClause.trim() && <Row label="Filter"><code>{choice.whereClause.trim()}</code></Row>}
      </dl>
      <div>
        <h4 className="mb-2 text-sm font-semibold text-gray-900">Environment variables</h4>
        {envNames.length === 0 ? (
          <p className="text-sm text-gray-500">The connection URLs are written into the configuration, so no environment variables are needed.</p>
        ) : (
          <ul className="space-y-2">
            {envNames.map((n) => <EnvRow key={n} name={n} defined={!!envVars?.some((v) => v.key === n)} projectId={projectId} canCreate={!isCloud} />)}
          </ul>
        )}
      </div>
      <Collapsible open={showDetails} onToggle={() => setShowDetails((v) => !v)} label="Group and description">
        <div className="space-y-4">
          <FieldShell label="Group name"><input className={inputClass} value={details.groupName} onChange={(e) => setDetails({ ...details, groupName: e.target.value })} /></FieldShell>
          <FieldShell label="Description"><textarea className={inputClass} rows={2} value={details.description} onChange={(e) => setDetails({ ...details, description: e.target.value })} /></FieldShell>
        </div>
      </Collapsible>
      <Collapsible open={showYaml} onToggle={() => setShowYaml((v) => !v)} label="Preview YAML">
        <pre className="max-h-56 overflow-auto rounded-md bg-gray-900 p-3 text-xs text-gray-100">{yaml.dump({ type: componentType, attributes }, { lineWidth: 100, noRefs: true })}</pre>
      </Collapsible>
    </div>
  );

  return (
    <WizardShell
      title="Replicate a database table"
      description="Copy a table from one database to another with Sling."
      steps={[...STEPS]}
      stepIndex={step}
      onStep={setStep}
      problem={problems[step]}
      saving={saving}
      finishLabel="Add replication"
      onFinish={save}
      onClose={onClose}
      onUseFullForm={() => onUseFullForm(componentType)}
    >
      {[connections, tables, mode, review][step]}
    </WizardShell>
  );
}

function EnvRow({ name, defined, projectId, canCreate }: { name: string; defined: boolean; projectId: string; canCreate: boolean }) {
  const [creating, setCreating] = useState(false);
  return (
    <li className="rounded-md border border-gray-200 px-3 py-2 text-sm">
      <div className="flex items-center justify-between">
        <code className="text-gray-900">{name}</code>
        {defined ? (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-700"><Check className="h-3.5 w-3.5" /> Defined</span>
        ) : canCreate && !creating ? (
          <button type="button" className="text-xs font-medium text-blue-600 hover:underline" onClick={() => setCreating(true)}>Not defined — create it</button>
        ) : (
          <span className="text-xs text-amber-700">Not defined</span>
        )}
      </div>
      {creating && !defined && <CreateEnvVarForm projectId={projectId} initialName={name} onCreated={() => setCreating(false)} onCancel={() => setCreating(false)} />}
    </li>
  );
}
