import React, { useEffect, useMemo, useState } from 'react';
import { Pencil,
  Bell, Plus, Trash2, X, Upload, Download, ChevronRight, 
  Loader2, CheckCircle2, Table as TableIcon, Play,
  FolderOpen, Clock, Activity, TrendingUp, Cloud, Info, Copy, 
  Code2, Target, Send, Mail, MessageSquare, PhoneCall, Webhook, Users as UsersIcon,
} from 'lucide-react';
import { pressOutside, useEscape } from '@/hooks/useEscape';
import { useProjectStore } from '@/hooks/useProject';
import { alertsApi, type AlertPolicy, type AlertPolicyType, type AlertsFile, type CloudAlertsFile, type CloudAlertPolicy } from '@/services/api';
import { PageHeader } from './PageHeader';
import { BackButton } from './BackButton';
import { notify, confirmDialog } from './Notifications';
import { Notice } from './Notice';
import { LocalAlerts } from './LocalAlerts';
import { useSimpleMode } from '@/hooks/useSimpleMode';

/**
 * Alert Policies surface -- lists local policies (parsed from the
 * project's YAML file), lets users create / edit / delete, and offers
 * bidirectional sync with Dagster+. Everything hinges on ONE canonical
 * YAML file (usually `alert_policies.yaml` at the project root)
 * because `dg api alert-policy sync <path>` operates on a single file
 * and destructively replaces the org's policy set on push.
 */
export function AlertsPanel() {
  const { advanced } = useSimpleMode();
  const { currentProject } = useProjectStore();
  const [state, setState] = useState<AlertsFile | CloudAlertsFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wizardMode, setWizardMode] = useState<{ mode: 'create' } | { mode: 'edit'; policy: AlertPolicy } | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  // Raw JSON document editor -- still the path for EDITING an existing
  // cloud policy (see CloudAlertPolicy docs: Dagster+'s document schema
  // has union-shaped fields it validates server-side). Creating a new
  // cloud policy now goes through the same step wizard local projects
  // use instead (see handleCloudWizardSave) -- decoding an existing
  // document back into a wizard draft is a separate piece not built yet,
  // so editing stays on this raw editor for now.
  const [cloudEditorFor, setCloudEditorFor] = useState<{ isNew: boolean; text: string; was?: string } | null>(null);
  const [cloudSaving, setCloudSaving] = useState(false);
  const [mutingId, setMutingId] = useState<string | null>(null);
  // Clicking a policy used to jump straight into the raw JSON editor --
  // fine for making a change, bad for just wanting to see what a policy
  // does. This shows a parsed, readable summary first; "Edit as JSON"
  // inside it drops into the same raw editor as before.
  const [detailFor, setDetailFor] = useState<CloudAlertPolicy | null>(null);

  const closeCloudEditor = async () => {
    if (cloudSaving || !cloudEditorFor) return;
    if (cloudEditorFor.was !== undefined && cloudEditorFor.was !== cloudEditorFor.text && !(await askToDrop())) return;
    setCloudEditorFor(null);
  };
  useEscape(() => void closeCloudEditor(), !!cloudEditorFor);

  const isCloudProject = !!(currentProject as any)?.is_dagster_plus;

  const refresh = async () => {
    if (!currentProject) return;
    setLoading(true);
    setError(null);
    try {
      const r = await alertsApi.list(currentProject.id);
      setState(r);
    } catch (e: any) {
      setError(e?.response?.data?.detail || e?.message || 'Failed to load alerts.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { refresh(); /* eslint-disable-next-line */ }, [currentProject?.id]);

  const handleSave = async (updated: AlertPolicy, isEdit: boolean, originalName?: string) => {
    // Only ever invoked from the local (non-cloud) editing UI below, where
    // the backend always returns AlertsFile -- CloudAlertsFile is
    // read-only and never routes here.
    const localState = state as AlertsFile | null;
    if (!currentProject || !localState) return;
    let next: AlertPolicy[];
    if (isEdit && originalName) {
      next = localState.policies.map((p) => (p.name === originalName ? updated : p));
    } else {
      // Reject duplicate name inline (backend also guards).
      if (localState.policies.some((p) => p.name === updated.name)) {
        notify.error(`A policy named "${updated.name}" already exists.`);
        return;
      }
      next = [...localState.policies, updated];
    }
    try {
      const r = await alertsApi.save(currentProject.id, next);
      setState(r);
      setWizardMode(null);
      notify.success(`Alert policy ${isEdit ? 'updated' : 'created'}: ${updated.name}`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Failed to save policy.');
    }
  };

  const handleDelete = async (name: string) => {
    if (!currentProject) return;
    if (!(await confirmDialog(`Delete the alert "${name}"? It is removed here. Run Sync to remove it from Dagster+ too.`, { title: 'Delete alert', destructive: true }))) return;
    try {
      const r = await alertsApi.remove(currentProject.id, name);
      setState(r);
      notify.success(`Deleted "${name}".`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Delete failed.');
    }
  };

  const handleCloudSave = async () => {
    if (!currentProject || !cloudEditorFor) return;
    let document: Record<string, any>;
    try {
      document = JSON.parse(cloudEditorFor.text);
    } catch (e: any) {
      notify.error(`Invalid JSON: ${e?.message || e}`);
      return;
    }
    setCloudSaving(true);
    try {
      const r = await alertsApi.saveCloud(currentProject.id, document);
      setState(r);
      setCloudEditorFor(null);
      notify.success(`Saved "${document.name}". Dagster+ may take a moment to reflect it.`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Failed to save policy.');
    } finally {
      setCloudSaving(false);
    }
  };

  // A cloud project's "New policy" AND "Edit" both use the SAME step
  // wizard local projects use (previously cloud-only offered a raw JSON
  // editor -- fine for tweaking an already-correct document, bad for
  // authoring one from scratch). Editing decodes the existing document
  // via decodeCloudDocument first (see handleCloudEditWizard below);
  // "Edit as JSON" stays available as a fallback for anything the
  // wizard's simplified model can't represent (flagged via
  // extra_config.raw_document when decoding hits one of those).
  const [decodingWizardFor, setDecodingWizardFor] = useState<string | null>(null);

  const handleCloudWizardSave = async (policy: AlertPolicy) => {
    if (!currentProject) return;
    const isEdit = wizardMode?.mode === 'edit';
    try {
      const r = await alertsApi.saveCloudFromWizard(currentProject.id, policy);
      setState(r);
      setWizardMode(null);
      notify.success(`Alert policy ${isEdit ? 'updated' : 'created'}: ${policy.name}`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Failed to save policy.');
    }
  };

  const handleCloudEditWizard = async (policy: CloudAlertPolicy) => {
    if (!currentProject) return;
    setDecodingWizardFor(policy.id);
    try {
      const decoded = await alertsApi.decodeCloudDocument(currentProject.id, policy.document ?? { name: policy.name });
      // `raw_document` is only set when the decoder hit something the
      // wizard's simplified model can't fully represent (custom
      // selection syntax, scoping to specific code locations/jobs, an
      // event type with no checkbox, etc.) -- saving through the wizard
      // from here on would simplify it away rather than preserve it, so
      // ask first instead of doing that silently.
      if (decoded.extra_config?.raw_document) {
        const ok = await confirmDialog(
          `"${policy.name}" has settings the wizard doesn't support yet (custom scoping, selection syntax, or event types beyond the wizard's checkboxes). Editing here will simplify it down to what the wizard shows -- use "Edit as JSON" instead to keep everything as-is.`,
          { title: 'Policy has advanced settings' },
        );
        if (!ok) return;
      }
      setWizardMode({ mode: 'edit', policy: decoded });
      setDetailFor(null);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Failed to decode this policy for editing.');
    } finally {
      setDecodingWizardFor(null);
    }
  };

  const handleCloudDelete = async (policy: CloudAlertPolicy) => {
    if (!currentProject) return;
    const ok = await confirmDialog(`Delete alert policy "${policy.name}"? This deletes it from Dagster+ directly -- there's no undo.`, { title: 'Delete alert policy', destructive: true });
    if (!ok) return;
    try {
      const r = await alertsApi.removeCloud(currentProject.id, policy.name);
      setState(r);
      notify.success(`Deleted "${policy.name}".`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Delete failed.');
    }
  };

  const handleCloudMute = async (policy: CloudAlertPolicy, seconds: number | null) => {
    if (!currentProject) return;
    setMutingId(policy.id);
    try {
      const r = await alertsApi.muteCloud(currentProject.id, policy.id, seconds);
      setState(r);
      notify.success(seconds ? `Muted "${policy.name}".` : `Unmuted "${policy.name}".`);
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Failed to update mute state.');
    } finally {
      setMutingId(null);
    }
  };

  if (isCloudProject) {
    const cloudPolicies = (state && 'is_cloud' in state) ? state.policies : [];
    return (
      <div className="h-full flex flex-col overflow-hidden bg-gray-50">
      <PageHeader title="Alerts" about="Be told when something needs you." />
        <div className="flex-shrink-0 px-4 py-3 border-b border-gray-200 bg-white flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Cloud className="w-4 h-4 text-blue-500 flex-shrink-0" />
            <span className="text-sm text-gray-700 truncate">These are your alerts in Dagster+. Changes here take effect there right away.</span>
          </div>
          <button
            onClick={() => setWizardMode({ mode: 'create' })}
            className="flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-primary-foreground bg-primary rounded-md hover:bg-accent"
          >
            <Plus className="w-4 h-4" />
            New alert
          </button>
        </div>
        {loading && cloudPolicies.length === 0 ? (
          <div className="flex-1 flex items-center justify-center text-gray-500 text-sm">
            <Loader2 className="w-4 h-4 animate-spin mr-2" /> Loading alert policies…
          </div>
        ) : error ? (
          <div className="flex-1 flex items-center justify-center text-red-600 text-sm p-6 text-center">{error}</div>
        ) : cloudPolicies.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-gray-600">
            <Bell className="h-8 w-8 text-gray-300" aria-hidden />
            <p className="max-w-md">Nobody is told yet when a run fails, data is late, or a check doesn’t pass. Add an alert to get an email or a Slack message.</p>
            <button type="button" onClick={() => setWizardMode({ mode: 'create' })} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 font-medium text-gray-800 hover:bg-gray-50"><Plus className="h-4 w-4" aria-hidden />Add an alert</button>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto divide-y divide-gray-200">
            {cloudPolicies.map((p) => {
              const isMuted = !!p.muted_until && p.muted_until * 1000 > Date.now();
              return (
              <div key={p.id} className="p-4 hover:bg-gray-50 group cursor-pointer" onClick={() => setDetailFor(p)}>
                <div className="flex items-center gap-2">
                  <Bell className={`w-4 h-4 flex-shrink-0 ${p.enabled ? 'text-blue-500' : 'text-gray-300'}`} />
                  <h3 className="text-sm font-semibold text-gray-900">{p.name}</h3>
                  {!p.enabled && (
                    <span className="text-[10px] uppercase tracking-wide bg-gray-100 text-gray-500 px-1.5 py-0.5 rounded">Disabled</span>
                  )}
                  {p.is_code_backed && (
                    <span className="text-[10px] uppercase tracking-wide bg-purple-50 text-purple-600 border border-purple-200 px-1.5 py-0.5 rounded" title="Defined in this project's Python code -- edit there, not here.">
                      Code-defined
                    </span>
                  )}
                  {isMuted && (
                    <span className="text-[10px] uppercase tracking-wide bg-amber-50 text-amber-600 border border-amber-200 px-1.5 py-0.5 rounded" title={`Muted until ${new Date(p.muted_until! * 1000).toLocaleString()}`}>
                      Muted
                    </span>
                  )}
                  <div className="ml-auto flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity" onClick={(e) => e.stopPropagation()}>
                    <button
                      onClick={() => handleCloudMute(p, isMuted ? null : 60 * 60 * 24)}
                      disabled={mutingId === p.id}
                      className={`p-1.5 rounded disabled:opacity-50 ${isMuted ? 'text-amber-600 hover:bg-amber-50' : 'text-gray-500 hover:bg-gray-100'}`}
                      title={isMuted ? 'Unmute' : 'Mute for 24 hours'}
                    >
                      {mutingId === p.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Clock className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      onClick={() => setDetailFor(p)}
                      className="p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 rounded"
                      title={p.is_code_backed ? 'View details (defined in code -- read-only)' : 'View details / edit'}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => !p.is_code_backed && handleCloudDelete(p)}
                      disabled={p.is_code_backed}
                      className="p-1.5 text-gray-500 hover:bg-red-50 hover:text-red-600 rounded disabled:opacity-30 disabled:cursor-not-allowed"
                      title={p.is_code_backed ? "Defined in code -- can't delete here" : 'Delete'}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                {p.description && <p className="text-xs text-gray-600 mt-1 ml-6">{p.description}</p>}
                <div className="flex items-center flex-wrap gap-x-4 gap-y-1 mt-2 ml-6 text-xs text-gray-500">
                  {p.notification_type && <span>Via: {p.notification_type}</span>}
                  {p.target_types.length > 0 && <span>About: {p.target_types.join(', ')}</span>}
                  {p.event_types.length > 0 && <span>When: {p.event_types.map(humanizeKey).join(', ')}</span>}
                </div>
              </div>
              );
            })}
          </div>
        )}

        {detailFor && (
          <CloudAlertDetailPanel
            policy={detailFor}
            onClose={() => setDetailFor(null)}
            onEditJson={() => {
              setCloudEditorFor({ isNew: false, text: JSON.stringify(detailFor.document ?? { name: detailFor.name }, null, 2) });
              setDetailFor(null);
            }}
            onEditWizard={() => handleCloudEditWizard(detailFor)}
            onMute={(seconds) => handleCloudMute(detailFor, seconds)}
            onDelete={() => { setDetailFor(null); handleCloudDelete(detailFor); }}
            muting={mutingId === detailFor.id}
            decoding={decodingWizardFor === detailFor.id}
          />
        )}

        {cloudEditorFor && (
          <div className="fixed inset-0 bg-black/40 z-[110] flex items-center justify-center p-4" {...pressOutside(() => void closeCloudEditor())}>
            <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
              <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between">
                <h3 className="text-base font-semibold text-gray-900">{cloudEditorFor.isNew ? 'New alert policy' : 'Edit alert policy'}</h3>
                <button onClick={() => void closeCloudEditor()} aria-label="Close" className="text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
              </div>
              <div className="px-6 py-4 flex-1 overflow-y-auto">
                <p className="text-xs text-gray-500 mb-2">
                  Raw policy document, in the same shape Dagster+ stores it -- Dagster+ validates this server-side on save.
                </p>
                <textarea
                  value={cloudEditorFor.text}
                  onChange={(e) => setCloudEditorFor({ ...cloudEditorFor, text: e.target.value, was: cloudEditorFor.was ?? cloudEditorFor.text })}
                  className="w-full h-80 font-mono text-xs border border-gray-300 rounded p-3 focus:outline-none focus:ring-2 focus:ring-primary/30"
                  spellCheck={false}
                />
              </div>
              <div className="px-6 py-3 border-t border-gray-200 flex justify-end gap-2">
                <button onClick={() => void closeCloudEditor()} disabled={cloudSaving} className="px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 rounded-md disabled:opacity-50">
                  Cancel
                </button>
                <button onClick={handleCloudSave} disabled={cloudSaving} className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 flex items-center gap-1.5">
                  {cloudSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {wizardMode && (
          <AlertWizard
            initial={wizardMode.mode === 'edit' ? wizardMode.policy : null}
            onClose={() => setWizardMode(null)}
            onSave={handleCloudWizardSave}
            isCloud
          />
        )}
      </div>
    );
  }

  // Local (non-cloud) editing UI below -- the backend only ever returns
  // CloudAlertsFile for is_dagster_plus projects, which returned early
  // above, so state here is always the local, write-capable shape.
  const localState = state as AlertsFile | null;

  // Policies only run on Dagster+. Someone working on their own computer gets the alerts that do work here; the policy
  // editor stays for people who already keep policies in this project, or who turned on the advanced tabs.
  if (!advanced && !localState?.policies?.length) {
    return (
      <div className="h-full overflow-y-auto bg-gray-50">
        <PageHeader title="Alerts" about="Be told when something needs you." />
        <div className="px-8 pb-6"><LocalAlerts /></div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden bg-gray-50">
      <PageHeader title="Alerts" about="Be told when something needs you." />
      {/* Slim ribbon -- matches the Automation tab: no big page title
          (the sidebar already labels this view), just contextual meta
          on the left and action buttons on the right. */}
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 py-2 flex items-center justify-between gap-4">
        <div className="text-xs text-gray-500 min-w-0 truncate">
          {localState?.path && <>YAML: <span className="font-mono">{localState.path}</span></>}
          {localState?.policies?.length !== undefined && (
            <span className="ml-2">· {localState.policies.length} {localState.policies.length === 1 ? 'policy' : 'policies'}</span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={() => setSyncOpen(true)}
            disabled={!localState || localState.policies.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-700 border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
            title="Push local alerts to Dagster+ (destructive) or pull from Dagster+ into the local YAML"
          >
            <Upload className="w-4 h-4" />
            Sync with Dagster+
          </button>
          <button
            onClick={() => setWizardMode({ mode: 'create' })}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-primary-foreground bg-primary rounded-md hover:bg-accent"
          >
            <Plus className="w-4 h-4" />
            Create alert policy
          </button>
        </div>
      </div>

      {/* Body -- bg-gray-50 to match RunsPanel, so the shared amber
          Notice below renders on the same background as the "start dg
          dev" one there instead of looking like a different shade. */}
      <div className="flex-1 overflow-y-auto p-6 bg-gray-50">
        <div className="mb-6"><LocalAlerts /></div>
        <Notice icon={Info} className="mb-3">
          <strong>The policies below only run on Dagster+.</strong> Keep them here and use Sync to send them there. On this computer,
          use the alerts above.
        </Notice>

        {loading && <div className="text-center py-12 text-gray-500"><Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />Loading alerts…</div>}
        {error && <div className="p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">{error}</div>}
        {!loading && !error && localState && localState.policies.length === 0 && (
          <div className="text-center py-16">
            <Bell className="w-12 h-12 mx-auto mb-4 text-gray-300" />
            <p className="text-base font-medium text-gray-700">No alert policies yet</p>
            <p className="text-sm text-gray-500 mt-1 mb-6">
              {isCloudProject
                ? 'This Dagster+ deployment has no alert policies configured. Open the local project to author them and push with Sync.'
                : 'Create your first policy to get notified when assets fail, runs error out, agents go down, etc.'}
            </p>
            {!isCloudProject && (
              <button
                onClick={() => setWizardMode({ mode: 'create' })}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md"
              >
                <Plus className="w-4 h-4" />
                Create alert policy
              </button>
            )}
          </div>
        )}
        {!loading && !error && localState && localState.policies.length > 0 && (
          <PoliciesTable
            policies={localState.policies}
            onEdit={(p) => setWizardMode({ mode: 'edit', policy: p })}
            onDelete={handleDelete}
          />
        )}
      </div>

      {wizardMode && (
        <AlertWizard
          initial={wizardMode.mode === 'edit' ? wizardMode.policy : null}
          onClose={() => setWizardMode(null)}
          onSave={(p) =>
            handleSave(
              p,
              wizardMode.mode === 'edit',
              wizardMode.mode === 'edit' ? wizardMode.policy.name : undefined,
            )
          }
        />
      )}
      {syncOpen && (
        <SyncDialog
          onClose={() => setSyncOpen(false)}
          onDone={refresh}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function PoliciesTable({ policies, onEdit, onDelete, readOnly = false }: {
  policies: AlertPolicy[];
  onEdit: (p: AlertPolicy) => void;
  onDelete: (name: string) => void;
  readOnly?: boolean;
}) {
  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <table className="w-full text-sm">
        <thead className="bg-gray-50 border-b border-gray-100">
          <tr>
            <th className="text-left px-4 py-2 text-[10px] font-medium text-gray-600">Name</th>
            <th className="text-left px-4 py-2 text-[10px] font-medium text-gray-600">Type</th>
            <th className="text-left px-4 py-2 text-[10px] font-medium text-gray-600">Trigger</th>
            <th className="text-left px-4 py-2 text-[10px] font-medium text-gray-600">Notifies</th>
            <th className="text-left px-4 py-2 text-[10px] font-medium text-gray-600">Enabled</th>
            <th className="w-32 px-4 py-2"></th>
          </tr>
        </thead>
        <tbody>
          {policies.map((p) => (
            <tr key={p.name} className={`border-b border-gray-50 last:border-0 ${readOnly ? '' : 'hover:bg-gray-50/50'}`}>
              <td className="px-4 py-2">
                <div className="font-mono text-xs text-gray-900">{p.name}</div>
                {p.description && <div className="text-[11px] text-gray-500 mt-0.5">{p.description}</div>}
              </td>
              <td className="px-4 py-2"><TypeBadge type={p.type} /></td>
              <td className="px-4 py-2 text-[11px] text-gray-700">{triggerSummary(p)}</td>
              <td className="px-4 py-2 text-[11px] text-gray-700">{notificationSummary(p)}</td>
              <td className="px-4 py-2 text-xs">
                {p.enabled === false
                  ? <span className="text-gray-400">disabled</span>
                  : <span className="text-emerald-700">enabled</span>}
              </td>
              <td className="px-4 py-2 text-right">
                {!readOnly && (
                  <div className="flex items-center justify-end gap-1">
                    <button onClick={() => onEdit(p)} className="p-1.5 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded" title="Edit">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => onDelete(p.name)} className="p-1.5 text-gray-500 hover:text-rose-600 hover:bg-rose-50 rounded" title="Delete">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TYPE_META: Record<AlertPolicyType, { label: string; icon: any; color: string }> = {
  asset:            { label: 'Asset',          icon: TableIcon,   color: 'text-indigo-700 bg-indigo-50 border-indigo-200' },
  run:              { label: 'Run',            icon: Play,        color: 'text-blue-700 bg-blue-50 border-blue-200' },
  code_location:    { label: 'Code location',  icon: FolderOpen,  color: 'text-purple-700 bg-purple-50 border-purple-200' },
  automation:       { label: 'Automation',     icon: Clock,       color: 'text-amber-700 bg-amber-50 border-amber-200' },
  agent_downtime:   { label: 'Agent downtime', icon: Activity,    color: 'text-rose-700 bg-rose-50 border-rose-200' },
  insight_metric:   { label: 'Insight metric', icon: TrendingUp,  color: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
};

function TypeBadge({ type }: { type: AlertPolicyType }) {
  const meta = TYPE_META[type];
  const Icon = meta.icon;
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium rounded border ${meta.color}`}>
      <Icon className="w-3 h-3" />
      {meta.label}
    </span>
  );
}

function triggerSummary(p: AlertPolicy): string {
  switch (p.type) {
    case 'asset': {
      const sel = p.asset?.asset_selection;
      const events = p.asset?.events || [];
      const target = Array.isArray(sel) ? sel.slice(0, 2).join(', ') + (sel.length > 2 ? ` +${sel.length - 2}` : '') : (sel || p.asset?.asset_group || 'all assets');
      return `${target} · ${events.length ? events.join(', ') : 'no events'}`;
    }
    case 'run': {
      const ev = (p.run?.events || []).join(', ');
      return ev || 'no events';
    }
    case 'code_location': return 'load failure';
    case 'automation': return (p.automation?.events || []).join(', ') || 'tick_failure';
    case 'agent_downtime': return 'agent inactive > 5m';
    case 'insight_metric': return `${p.insight_metric?.metric || '—'} ${p.insight_metric?.comparison || 'gt'} ${p.insight_metric?.threshold ?? ''}`.trim();
  }
}

function notificationSummary(p: AlertPolicy): string {
  const n = p.notification_service || {};
  const parts: string[] = [];
  if (n.email) parts.push(`email(${n.email.email_addresses?.length || 0})`);
  if (n.slack) parts.push(`slack #${n.slack.slack_channel_name}`);
  if (n.ms_teams) parts.push('MS Teams');
  if (n.pagerduty) parts.push('PagerDuty');
  if (n.webhook) parts.push('webhook');
  return parts.length ? parts.join(' · ') : '—';
}

// ---------------------------------------------------------------------------
// WIZARD
// ---------------------------------------------------------------------------

type WizardStep = 1 | 2 | 3 | 4;

const askToDrop = () => confirmDialog("This alert isn't saved yet. Close it and lose what you filled in?", { title: 'Not saved yet', destructive: true, confirmLabel: 'Close' });

function AlertWizard({ initial, onClose, onSave, isCloud }: {
  initial: AlertPolicy | null;
  onClose: () => void;
  onSave: (p: AlertPolicy) => Promise<void>;
  // Cloud mode saves straight to Dagster+ via a document mutation, not a
  // local YAML file -- Step4Review's preview needs to know this so it
  // doesn't show a "YAML preview" for something that was never going to
  // become YAML.
  isCloud?: boolean;
}) {
  const [step, setStep] = useState<WizardStep>(initial ? 2 : 1);
  const [draft, setDraft] = useState<AlertPolicy>(() => initial ? deepClone(initial) : blankPolicy('asset'));

  const [saving, setSaving] = useState(false);
  const [start] = useState(draft);
  const close = async () => {
    if (saving || (JSON.stringify(draft) !== JSON.stringify(start) && !(await askToDrop()))) return;
    onClose();
  };
  useEscape(() => void close());
  const save = async () => {
    if (saving) return;
    setSaving(true);
    try { await onSave(draft); } finally { setSaving(false); }
  };

  const canContinue = (): boolean => {
    if (step === 1) return !!draft.type;
    if (step === 2) return isTargetsValid(draft);
    if (step === 3) return true; // notifications optional
    if (step === 4) return !!draft.name.trim();
    return false;
  };

  const next = () => setStep((s) => (Math.min(4, s + 1) as WizardStep));
  const back = () => setStep((s) => (Math.max(1, s - 1) as WizardStep));

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" {...pressOutside(() => void close())}>
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col">
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <div>
            <div className="text-xs text-gray-500">{initial ? 'Edit alert policy' : 'Alert policies / Create alert policy'}</div>
            <h2 className="text-base font-semibold text-gray-900">{initial ? `Edit "${initial.name}"` : 'Create a new alert policy'}</h2>
          </div>
          <button onClick={() => void close()} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700 rounded"><X className="w-5 h-5" /></button>
        </div>

        {/* Stepper */}
        <div className="px-5 py-3 border-b border-gray-100 flex items-center gap-6 text-sm">
          <StepPill n={1} label="Policy type" active={step === 1} done={step > 1} />
          <StepPill n={2} label="Targets & events" active={step === 2} done={step > 2} />
          <StepPill n={3} label="Notifications" active={step === 3} done={step > 3} />
          <StepPill n={4} label="Details & review" active={step === 4} done={false} />
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {step === 1 && <Step1Type draft={draft} setDraft={setDraft} />}
          {step === 2 && <Step2Targets draft={draft} setDraft={setDraft} />}
          {step === 3 && <Step3Notifications draft={draft} setDraft={setDraft} />}
          {step === 4 && <Step4Review draft={draft} setDraft={setDraft} isCloud={isCloud} />}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between">
          <button onClick={() => void close()} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Cancel</button>
          <div className="flex items-center gap-2">
            {step > 1 && (
              <BackButton inFooter onClick={back} />
            )}
            {step < 4 && (
              <button onClick={next} disabled={!canContinue()} className="inline-flex items-center gap-1 px-4 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50">
                Continue <ChevronRight className="w-4 h-4" />
              </button>
            )}
            {step === 4 && (
              <button onClick={() => void save()} disabled={!canContinue() || saving} className="inline-flex items-center gap-1 px-4 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50">
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />} Save policy
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function StepPill({ n, label, active, done }: { n: number; label: string; active: boolean; done: boolean }) {
  return (
    <div className={`flex items-center gap-1.5 text-xs ${active ? 'text-blue-700 font-medium' : done ? 'text-gray-500' : 'text-gray-400'}`}>
      <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${active ? 'bg-blue-600 text-white' : done ? 'bg-emerald-500 text-white' : 'bg-gray-200 text-gray-600'}`}>{done ? '✓' : n}</span>
      {label}
    </div>
  );
}

// ---------- Step 1: Policy type -----------------------------------------

function Step1Type({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const OPTIONS: { type: AlertPolicyType; label: string; icon: any; hint: string }[] = [
    { type: 'asset',          label: 'Asset',          icon: TableIcon,   hint: 'When a table or file is made, fails, is late, or doesn’t pass a check. For all of them, or the ones you pick.' },
    { type: 'run',            label: 'Run',            icon: Play,        hint: 'Triggers on job run success, failure, or time limit exceeded and may optionally include a set of configured tags.' },
    { type: 'code_location',  label: 'Code location',  icon: FolderOpen,  hint: 'Triggers when a code location fails to load due to an error.' },
    { type: 'automation',     label: 'Automation',     icon: Clock,       hint: 'Triggers when a tick failure occurs for schedules or sensors in the deployment.' },
    { type: 'agent_downtime', label: 'Agent downtime', icon: Activity,    hint: "Triggers when a Hybrid agent hasn't heartbeated within the last five minutes." },
    { type: 'insight_metric', label: 'Insight metric', icon: TrendingUp,  hint: 'Triggers when a metric limit is exceeded for any deployment in the organization.' },
  ];
  return (
    <div>
      <h3 className="text-sm font-medium text-gray-700 mb-4">Choose the type of alert you want to create</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {OPTIONS.map((o) => {
          const Icon = o.icon;
          const active = draft.type === o.type;
          return (
            <button
              key={o.type}
              onClick={() => setDraft(withType(draft, o.type))}
              className={`text-left p-3 rounded-lg border-2 transition ${
                active ? 'border-blue-500 bg-blue-50/40' : 'border-gray-200 hover:border-gray-300 bg-white'
              }`}
            >
              <div className="flex items-center gap-2 mb-1">
                <Icon className="w-4 h-4 text-gray-700" />
                <span className="text-sm font-semibold text-gray-900">{o.label}</span>
              </div>
              <p className="text-xs text-gray-600">{o.hint}</p>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------- Step 2: Targets & events ------------------------------------

function Step2Targets({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  switch (draft.type) {
    case 'asset':          return <AssetTargets draft={draft} setDraft={setDraft} />;
    case 'run':            return <RunTargets draft={draft} setDraft={setDraft} />;
    case 'code_location':  return <NoConfigNote label="Code location alerts fire automatically when a code location fails to load. No additional configuration needed." />;
    case 'automation':     return <AutomationTargets draft={draft} setDraft={setDraft} />;
    case 'agent_downtime': return <NoConfigNote label="Agent downtime alerts fire when a Hybrid agent hasn't heartbeated within the last 5 minutes. No additional configuration needed." />;
    case 'insight_metric': return <InsightMetricTargets draft={draft} setDraft={setDraft} />;
  }
}

function NoConfigNote({ label }: { label: string }) {
  return (
    <div className="p-4 bg-blue-50 border border-blue-200 rounded text-sm text-blue-900 flex items-start gap-2">
      <Info className="w-4 h-4 mt-0.5 flex-shrink-0" />
      <div>{label}</div>
    </div>
  );
}

const ASSET_EVENT_OPTIONS = [
  { v: 'materialization_success',     label: 'A table or file was made' },
  { v: 'materialization_failure',     label: 'Making a table or file failed' },
  { v: 'asset_check_failed',          label: 'A check didn’t pass' },
  { v: 'asset_check_severity',        label: 'A check gave a warning' },
  { v: 'freshness_slo_violation',     label: 'A table or file is late' },
];

function AssetTargets({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const { currentProject } = useProjectStore();
  const allGroups = useMemo(() => {
    const s = new Set<string>();
    for (const n of currentProject?.graph?.nodes || []) {
      if (n.node_kind === 'asset' && (n.data as any)?.group_name) s.add((n.data as any).group_name);
    }
    return Array.from(s).sort();
  }, [currentProject]);
  const allAssets = useMemo(() => {
    const s = new Set<string>();
    for (const n of currentProject?.graph?.nodes || []) {
      if (n.node_kind === 'asset') {
        const k = (n.data as any)?.asset_key;
        if (k) s.add(k);
      }
    }
    return Array.from(s).sort();
  }, [currentProject]);

  const asset = draft.asset || { events: [] };
  const events = new Set(asset.events || []);
  const selMode: 'all' | 'group' | 'keys' =
    asset.asset_group ? 'group' : Array.isArray(asset.asset_selection) ? 'keys' : 'all';

  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Which assets should this alert cover?</div>
        <div className="grid grid-cols-3 gap-2">
          <RadioCard label="All assets" active={selMode === 'all'} onClick={() =>
            setDraft(withAsset(draft, { ...asset, asset_selection: '*', asset_group: null }))
          } />
          <RadioCard label="Asset group" active={selMode === 'group'} onClick={() =>
            setDraft(withAsset(draft, { ...asset, asset_group: allGroups[0] || '', asset_selection: null }))
          } />
          <RadioCard label="Specific assets" active={selMode === 'keys'} onClick={() =>
            setDraft(withAsset(draft, { ...asset, asset_selection: [], asset_group: null }))
          } />
        </div>
      </div>
      {selMode === 'group' && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Group</label>
          <select
            value={asset.asset_group || ''}
            onChange={(e) => setDraft(withAsset(draft, { ...asset, asset_group: e.target.value }))}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
          >
            <option value="">Select a group…</option>
            {allGroups.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        </div>
      )}
      {selMode === 'keys' && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Asset keys ({(asset.asset_selection as string[] | undefined)?.length || 0} selected)</label>
          <MultiPicker
            all={allAssets}
            selected={(asset.asset_selection as string[] | undefined) || []}
            onChange={(next) => setDraft(withAsset(draft, { ...asset, asset_selection: next }))}
          />
        </div>
      )}
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Events</div>
        <div className="space-y-1.5">
          {ASSET_EVENT_OPTIONS.map((ev) => (
            <label key={ev.v} className="flex items-center gap-2 text-sm text-gray-800">
              <input
                type="checkbox"
                checked={events.has(ev.v)}
                onChange={() => {
                  const next = new Set(events);
                  if (next.has(ev.v)) next.delete(ev.v); else next.add(ev.v);
                  setDraft(withAsset(draft, { ...asset, events: Array.from(next) }));
                }}
              />
              {ev.label} <span className="text-[10px] text-gray-400 font-mono ml-1">{ev.v}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

const RUN_EVENT_OPTIONS = [
  { v: 'run_success', label: 'Run succeeded' },
  { v: 'run_failure', label: 'Run failed' },
  { v: 'run_time_limit_exceeded', label: 'Run time limit exceeded' },
];

function RunTargets({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const run = draft.run || { events: [] };
  const events = new Set(run.events || []);
  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Events</div>
        <div className="space-y-1.5">
          {RUN_EVENT_OPTIONS.map((ev) => (
            <label key={ev.v} className="flex items-center gap-2 text-sm text-gray-800">
              <input
                type="checkbox"
                checked={events.has(ev.v)}
                onChange={() => {
                  const next = new Set(events);
                  if (next.has(ev.v)) next.delete(ev.v); else next.add(ev.v);
                  setDraft(withRun(draft, { ...run, events: Array.from(next) }));
                }}
              />
              {ev.label} <span className="text-[10px] text-gray-400 font-mono ml-1">{ev.v}</span>
            </label>
          ))}
        </div>
      </div>
      {events.has('run_time_limit_exceeded') && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Time limit (seconds)</label>
          <input
            type="number"
            value={run.time_limit_seconds ?? ''}
            onChange={(e) => setDraft(withRun(draft, { ...run, time_limit_seconds: e.target.value ? Number(e.target.value) : null }))}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
            placeholder="e.g. 3600"
          />
        </div>
      )}
      <TagsEditor
        label="Only fire on runs with these tags (optional)"
        tags={run.tags || null}
        onChange={(next) => setDraft(withRun(draft, { ...run, tags: next }))}
      />
    </div>
  );
}

function AutomationTargets({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const auto = draft.automation || { events: ['tick_failure'], include_schedules: true, include_sensors: true };
  const events = new Set(auto.events || []);
  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Events</div>
        <label className="flex items-center gap-2 text-sm text-gray-800">
          <input
            type="checkbox"
            checked={events.has('tick_failure')}
            onChange={() => {
              const next = new Set(events);
              if (next.has('tick_failure')) next.delete('tick_failure'); else next.add('tick_failure');
              setDraft(withAutomation(draft, { ...auto, events: Array.from(next) }));
            }}
          />
          Tick failure <span className="text-[10px] text-gray-400 font-mono">tick_failure</span>
        </label>
      </div>
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Scope</div>
        <label className="flex items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" checked={auto.include_schedules !== false} onChange={(e) => setDraft(withAutomation(draft, { ...auto, include_schedules: e.target.checked }))} />
          Include schedules
        </label>
        <label className="flex items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" checked={auto.include_sensors !== false} onChange={(e) => setDraft(withAutomation(draft, { ...auto, include_sensors: e.target.checked }))} />
          Include sensors
        </label>
      </div>
    </div>
  );
}

function InsightMetricTargets({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const im = draft.insight_metric || { metric: 'dagster_credits', comparison: 'gt', threshold: 0 };
  return (
    <div className="space-y-4">
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">Metric</label>
        <input
          type="text"
          value={im.metric}
          onChange={(e) => setDraft(withInsightMetric(draft, { ...im, metric: e.target.value }))}
          placeholder="e.g. dagster_credits"
          className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
        />
      </div>
      <div className="flex gap-3">
        <div className="flex-1">
          <label className="block text-xs font-medium text-gray-700 mb-1">Comparison</label>
          <select
            value={im.comparison || 'gt'}
            onChange={(e) => setDraft(withInsightMetric(draft, { ...im, comparison: e.target.value }))}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
          >
            <option value="gt">&gt; (greater than)</option>
            <option value="gte">&ge; (greater or equal)</option>
            <option value="lt">&lt; (less than)</option>
            <option value="lte">&le; (less or equal)</option>
          </select>
        </div>
        <div className="flex-1">
          <label className="block text-xs font-medium text-gray-700 mb-1">Threshold</label>
          <input
            type="number"
            value={im.threshold ?? ''}
            onChange={(e) => setDraft(withInsightMetric(draft, { ...im, threshold: e.target.value ? Number(e.target.value) : null }))}
            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
          />
        </div>
      </div>
    </div>
  );
}

// ---------- Step 3: Notifications --------------------------------------

function Step3Notifications({ draft, setDraft }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void }) {
  const notif = draft.notification_service || {};
  const setNotif = (n: NonNullable<AlertPolicy['notification_service']>) =>
    setDraft({ ...draft, notification_service: n });
  const currentChannel: 'email' | 'slack' | 'ms_teams' | 'pagerduty' | 'webhook' | null =
    notif.email ? 'email'
    : notif.slack ? 'slack'
    : notif.ms_teams ? 'ms_teams'
    : notif.pagerduty ? 'pagerduty'
    : notif.webhook ? 'webhook'
    : null;

  const pickChannel = (c: 'email' | 'slack' | 'ms_teams' | 'pagerduty' | 'webhook' | null) => {
    if (c === null) return setNotif({});
    // Exactly one channel per policy.
    if (c === 'email')     return setNotif({ email: { email_addresses: [] } });
    if (c === 'slack')     return setNotif({ slack: { slack_channel_name: '' } });
    if (c === 'ms_teams')  return setNotif({ ms_teams: { ms_teams_webhook_url: '' } });
    if (c === 'pagerduty') return setNotif({ pagerduty: { integration_key: '' } });
    if (c === 'webhook')   return setNotif({ webhook: { url: '' } });
  };

  return (
    <div className="space-y-4">
      <div>
        <div className="text-xs font-medium text-gray-700 mb-2">Notification channel</div>
        <div className="grid grid-cols-5 gap-2">
          {(['email', 'slack', 'ms_teams', 'pagerduty', 'webhook'] as const).map((c) => (
            <RadioCard key={c} label={c.replace('_', ' ')} active={currentChannel === c} onClick={() => pickChannel(c)} />
          ))}
        </div>
      </div>
      {currentChannel === 'email' && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Email addresses (comma or newline separated)</label>
          <textarea
            value={(notif.email?.email_addresses || []).join('\n')}
            onChange={(e) => setNotif({ email: { email_addresses: e.target.value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) } })}
            rows={3}
            className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
            placeholder="alice@example.com&#10;bob@example.com"
          />
        </div>
      )}
      {currentChannel === 'slack' && (
        <div className="space-y-2">
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Slack channel</label>
            <input
              type="text"
              value={notif.slack?.slack_channel_name || ''}
              onChange={(e) => setNotif({ slack: { ...notif.slack!, slack_channel_name: e.target.value } })}
              placeholder="#data-alerts"
              className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Slack workspace (optional)</label>
            <input
              type="text"
              value={notif.slack?.slack_workspace_name || ''}
              onChange={(e) => setNotif({ slack: { ...notif.slack!, slack_workspace_name: e.target.value } })}
              placeholder="acme"
              className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
            />
          </div>
        </div>
      )}
      {currentChannel === 'ms_teams' && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">MS Teams webhook URL</label>
          <input
            type="text"
            value={notif.ms_teams?.ms_teams_webhook_url || ''}
            onChange={(e) => setNotif({ ms_teams: { ms_teams_webhook_url: e.target.value } })}
            className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
            placeholder="https://outlook.office.com/webhook/..."
          />
        </div>
      )}
      {currentChannel === 'pagerduty' && (
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">PagerDuty integration key</label>
          <input
            type="text"
            value={notif.pagerduty?.integration_key || ''}
            onChange={(e) => setNotif({ pagerduty: { integration_key: e.target.value } })}
            className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
          />
        </div>
      )}
      {currentChannel === 'webhook' && (
        <div className="space-y-2">
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Webhook URL</label>
            <input
              type="text"
              value={notif.webhook?.url || ''}
              onChange={(e) => setNotif({ webhook: { ...notif.webhook!, url: e.target.value } })}
              placeholder="https://example.com/dagster-alerts"
              className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
            />
          </div>
        </div>
      )}
      {currentChannel === null && (
        <p className="text-xs text-gray-500 italic">
          No notification channel selected. The policy will be saved but won't route anywhere until you pick one.
        </p>
      )}
    </div>
  );
}

// ---------- Step 4: Details & review -----------------------------------

function Step4Review({ draft, setDraft, isCloud }: { draft: AlertPolicy; setDraft: (d: AlertPolicy) => void; isCloud?: boolean }) {
  const { currentProject } = useProjectStore();
  const [yamlPreview, setYamlPreview] = useState<string>('');
  useEffect(() => {
    // `alertsApi.preview` renders what would be written to the project's
    // local alert_policies.yaml -- meaningless for a cloud project, which
    // saves straight to Dagster+ via a document mutation instead (see
    // _policy_to_cloud_document on the backend).
    if (!currentProject || isCloud) return;
    alertsApi.preview(currentProject.id, [draft]).then((r) => setYamlPreview(r.yaml)).catch(() => setYamlPreview(''));
  }, [currentProject, draft, isCloud]);

  return (
    <div className="space-y-4">
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">Policy name (snake_case)</label>
        <input
          type="text"
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          placeholder="orders_pipeline_failures"
          className="w-full text-sm font-mono border border-gray-300 rounded px-2 py-1.5"
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">Description (optional)</label>
        <textarea
          value={draft.description || ''}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          rows={2}
          className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
          placeholder="Human-readable description of what this alert catches"
        />
      </div>
      <label className="flex items-center gap-2 text-sm text-gray-800">
        <input type="checkbox" checked={draft.enabled !== false} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
        Enabled
      </label>
      {isCloud ? (
        <div className="p-3 bg-blue-50 border border-blue-200 rounded text-xs text-blue-900 flex items-start gap-2">
          <Cloud className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          <div>Saving creates this policy directly in Dagster+ -- no local file involved.</div>
        </div>
      ) : (
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-xs font-medium text-gray-700">YAML preview</label>
            <button
              onClick={() => { navigator.clipboard.writeText(yamlPreview); notify.success('YAML copied'); }}
              className="inline-flex items-center gap-1 text-[11px] text-blue-700 hover:text-blue-900"
            >
              <Copy className="w-3 h-3" /> Copy
            </button>
          </div>
          <pre className="text-[11px] font-mono bg-gray-900 text-gray-100 rounded p-3 overflow-x-auto max-h-64 whitespace-pre">
            {yamlPreview || '# generating preview…'}
          </pre>
        </div>
      )}
    </div>
  );
}

// ---------- Sync dialog -----------------------------------------------

function SyncDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { currentProject } = useProjectStore();
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);

  if (!currentProject) return null;

  const doPush = async () => {
    if (!confirmed) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await alertsApi.syncToCloud(currentProject.id, true);
      setResult({ ok: r.success, msg: r.detail });
      if (r.success) onDone();
    } catch (e: any) {
      setResult({ ok: false, msg: e?.response?.data?.detail || e?.message || 'Push failed.' });
    } finally {
      setBusy(false);
    }
  };
  const doPull = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await alertsApi.syncFromCloud(currentProject.id);
      setResult({ ok: true, msg: `Pulled ${r.policies.length} ${r.policies.length === 1 ? 'policy' : 'policies'} into ${r.path}.` });
      onDone();
    } catch (e: any) {
      setResult({ ok: false, msg: e?.response?.data?.detail || e?.message || 'Pull failed.' });
    } finally {
      setBusy(false);
    }
  };

  const close = () => { if (!busy) onClose(); };
  useEscape(close);

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-6" {...pressOutside(close)}>
      <div className="bg-white rounded-lg shadow-2xl w-full max-w-lg" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
            <Cloud className="w-4 h-4 text-blue-600" />
            Sync alerts with Dagster+
          </h2>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 space-y-4">
          <Notice>
              <strong>Extreme caution.</strong> There's only one canonical set of alerts per Dagster+ deployment.
              Pushing REPLACES the entire set on Dagster+ with what's in your local YAML. Any policy that exists
              in Dagster+ but not in the file will be deleted. Pulling REPLACES your local YAML with what's currently
              live on Dagster+.
          </Notice>

          <div className="p-3 border border-gray-200 rounded">
            <div className="text-sm font-medium text-gray-900 mb-1 flex items-center gap-1.5">
              <Upload className="w-4 h-4 text-blue-600" /> Push local → Dagster+
            </div>
            <p className="text-xs text-gray-600 mb-2">Runs <code className="font-mono">dg api alert-policy sync</code> against your local alerts YAML.</p>
            <label className="flex items-center gap-2 text-xs text-gray-800 mb-2">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              I understand this will overwrite the entire alert set on the Dagster+ deployment.
            </label>
            <button
              onClick={doPush}
              disabled={!confirmed || busy}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
              Push to Dagster+
            </button>
          </div>

          <div className="p-3 border border-gray-200 rounded">
            <div className="text-sm font-medium text-gray-900 mb-1 flex items-center gap-1.5">
              <Download className="w-4 h-4 text-emerald-600" /> Pull Dagster+ → local
            </div>
            <p className="text-xs text-gray-600 mb-2">Overwrites your local YAML with whatever's currently live on the deployment.</p>
            <button
              onClick={doPull}
              disabled={busy}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded disabled:opacity-50"
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
              Pull from Dagster+
            </button>
          </div>

          {result && (
            <div className={`p-3 rounded text-xs ${result.ok ? 'bg-emerald-50 border border-emerald-200 text-emerald-900' : 'bg-rose-50 border border-rose-200 text-rose-900'}`}>
              {result.msg}
            </div>
          )}
        </div>
        <div className="px-5 py-3 border-t border-gray-200 flex justify-end">
          <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Close</button>
        </div>
      </div>
    </div>
  );
}

// ---------- Small primitives ------------------------------------------

function RadioCard({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`text-left p-2 rounded border-2 text-sm capitalize transition ${active ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300 bg-white'}`}
    >
      {label}
    </button>
  );
}

function MultiPicker({ all, selected, onChange }: { all: string[]; selected: string[]; onChange: (next: string[]) => void }) {
  const [q, setQ] = useState('');
  const shown = q ? all.filter((a) => a.toLowerCase().includes(q.toLowerCase())) : all;
  const sel = new Set(selected);
  return (
    <div>
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search asset keys…"
        className="w-full text-xs border border-gray-300 rounded px-2 py-1 mb-1.5"
      />
      <div className="max-h-40 overflow-y-auto border border-gray-200 rounded bg-white">
        {shown.slice(0, 200).map((a) => {
          const isSel = sel.has(a);
          return (
            <label key={a} className="flex items-center gap-2 px-2 py-1 text-xs hover:bg-gray-50 cursor-pointer">
              <input
                type="checkbox"
                checked={isSel}
                onChange={() => {
                  const next = new Set(sel);
                  if (isSel) next.delete(a); else next.add(a);
                  onChange(Array.from(next).sort());
                }}
              />
              <span className="font-mono">{a}</span>
            </label>
          );
        })}
        {shown.length === 0 && <div className="p-3 text-xs text-gray-500 italic">No matches.</div>}
      </div>
    </div>
  );
}

function TagsEditor({ label, tags, onChange }: { label: string; tags: Record<string, string> | null; onChange: (next: Record<string, string> | null) => void }) {
  const entries = Object.entries(tags || {});
  const [k, setK] = useState('');
  const [v, setV] = useState('');
  const add = () => {
    if (!k.trim()) return;
    const next = { ...(tags || {}), [k.trim()]: v };
    onChange(next);
    setK(''); setV('');
  };
  const remove = (kk: string) => {
    const next = { ...(tags || {}) };
    delete next[kk];
    onChange(Object.keys(next).length ? next : null);
  };
  return (
    <div>
      <div className="text-xs font-medium text-gray-700 mb-1">{label}</div>
      {entries.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-2">
          {entries.map(([kk, vv]) => (
            <span key={kk} className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-mono bg-gray-100 border border-gray-200 rounded">
              {kk}={vv}
              <button onClick={() => remove(kk)} className="opacity-60 hover:opacity-100"><X className="w-2.5 h-2.5" /></button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-1">
        <input value={k} onChange={(e) => setK(e.target.value)} placeholder="key" className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 font-mono" />
        <input value={v} onChange={(e) => setV(e.target.value)} placeholder="value" className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 font-mono" />
        <button onClick={add} className="px-2 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded">Add</button>
      </div>
    </div>
  );
}

// ---------- helpers ---------------------------------------------------

function deepClone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }

function blankPolicy(type: AlertPolicyType): AlertPolicy {
  const base: AlertPolicy = { name: '', type, enabled: true, notification_service: {} };
  return withType(base, type);
}

function withType(p: AlertPolicy, type: AlertPolicyType): AlertPolicy {
  // Reset the type-specific sub-config so no stale fields leak into the YAML.
  const clean: AlertPolicy = { ...p, type, asset: null, run: null, code_location: null, automation: null, agent_downtime: null, insight_metric: null };
  if (type === 'asset')          clean.asset = { asset_selection: '*', events: [] };
  if (type === 'run')            clean.run = { events: [] };
  if (type === 'code_location')  clean.code_location = {};
  if (type === 'automation')     clean.automation = { events: ['tick_failure'], include_schedules: true, include_sensors: true };
  if (type === 'agent_downtime') clean.agent_downtime = {};
  if (type === 'insight_metric') clean.insight_metric = { metric: '', comparison: 'gt', threshold: 0 };
  return clean;
}

function withAsset(p: AlertPolicy, asset: NonNullable<AlertPolicy['asset']>): AlertPolicy {
  return { ...p, asset };
}
function withRun(p: AlertPolicy, run: NonNullable<AlertPolicy['run']>): AlertPolicy {
  return { ...p, run };
}
function withAutomation(p: AlertPolicy, automation: NonNullable<AlertPolicy['automation']>): AlertPolicy {
  return { ...p, automation };
}
function withInsightMetric(p: AlertPolicy, insight_metric: NonNullable<AlertPolicy['insight_metric']>): AlertPolicy {
  return { ...p, insight_metric };
}

function isTargetsValid(p: AlertPolicy): boolean {
  switch (p.type) {
    case 'asset':          return (p.asset?.events?.length || 0) > 0;
    case 'run':            return (p.run?.events?.length || 0) > 0;
    case 'code_location':  return true;
    case 'automation':     return (p.automation?.events?.length || 0) > 0;
    case 'agent_downtime': return true;
    case 'insight_metric': return !!p.insight_metric?.metric && p.insight_metric?.threshold !== null && p.insight_metric?.threshold !== undefined;
  }
}

// ---------- Cloud alert detail panel (read-only structured view) ----------
//
// Clicking a policy used to jump straight into the raw JSON editor --
// technically complete but not a great "let me see what this alert does"
// experience. This parses Dagster+'s document shape into a readable
// summary; "Edit" opens the same step wizard CREATE uses (via
// handleCloudEditWizard's decode step), "Edit as JSON" stays as a
// fallback for policies the wizard's simplified model can't fully
// represent.

const NOTIFICATION_SERVICE_META: Record<string, { icon: any; label: string }> = {
  slack: { icon: MessageSquare, label: 'Slack' },
  email: { icon: Mail, label: 'Email' },
  ms_teams: { icon: UsersIcon, label: 'Microsoft Teams' },
  microsoft_teams: { icon: UsersIcon, label: 'Microsoft Teams' },
  pagerduty: { icon: PhoneCall, label: 'PagerDuty' },
  webhook: { icon: Webhook, label: 'Webhook' },
};

function humanizeKey(e: string): string {
  return e.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[_\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function CloudAlertDetailPanel({
  policy, onClose, onEditJson, onEditWizard, onMute, onDelete, muting, decoding,
}: {
  policy: CloudAlertPolicy;
  onClose: () => void;
  onEditJson: () => void;
  onEditWizard: () => void;
  onMute: (seconds: number | null) => void;
  onDelete: () => void;
  muting: boolean;
  decoding: boolean;
}) {
  useEscape(onClose);
  const doc = policy.document || {};
  const isMuted = !!policy.muted_until && policy.muted_until * 1000 > Date.now();
  const svc = (doc.notification_service || {}) as Record<string, any>;
  const svcKey = Object.keys(svc)[0];
  const svcMeta = svcKey ? NOTIFICATION_SERVICE_META[svcKey] : null;
  const targets: any[] = Array.isArray(doc.alert_targets) ? doc.alert_targets : [];

  return (
    <div className="fixed inset-0 z-[110] flex" onClick={onClose}>
      <div className="flex-1 bg-black/30" />
      <div className="w-[440px] max-w-full bg-white h-full shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-3 border-b border-gray-200 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <Bell className={`w-4 h-4 flex-shrink-0 ${policy.enabled ? 'text-blue-500' : 'text-gray-300'}`} />
              <h3 className="text-sm font-semibold text-gray-900 truncate">{policy.name}</h3>
            </div>
            <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
              {!policy.enabled && <Badge tone="gray">Disabled</Badge>}
              {policy.is_code_backed && <Badge tone="purple">Code-defined</Badge>}
              {isMuted && <Badge tone="amber">Muted until {new Date(policy.muted_until! * 1000).toLocaleString()}</Badge>}
              {policy.source && <Badge tone="gray">{policy.source}</Badge>}
            </div>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded flex-shrink-0" aria-label="Close"><X className="w-4 h-4 text-gray-500" /></button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto flex-1">
          {policy.description && <p className="text-xs text-gray-600">{policy.description}</p>}

          <DetailSection title="Triggers on" icon={<Activity className="w-3.5 h-3.5" />}>
            {policy.event_types.length === 0 ? (
              <p className="text-xs text-gray-400 italic">No event types configured.</p>
            ) : (
              <div className="flex flex-wrap gap-1">
                {policy.event_types.map((e) => (
                  <span key={e} className="px-1.5 py-0.5 text-[11px] rounded bg-blue-50 text-blue-700 border border-blue-100">{humanizeKey(e)}</span>
                ))}
              </div>
            )}
          </DetailSection>

          <DetailSection title="Notification" icon={<Send className="w-3.5 h-3.5" />}>
            {!svcKey ? (
              <p className="text-xs text-gray-400 italic">No notification service configured.</p>
            ) : (
              <div className="flex items-start gap-2">
                {svcMeta ? <svcMeta.icon className="w-4 h-4 text-gray-500 flex-shrink-0 mt-0.5" /> : <Code2 className="w-4 h-4 text-gray-500 flex-shrink-0 mt-0.5" />}
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-gray-800">{svcMeta?.label || humanizeKey(svcKey)}</div>
                  <KeyValueList obj={svc[svcKey]} />
                </div>
              </div>
            )}
          </DetailSection>

          <DetailSection title="Targets" icon={<Target className="w-3.5 h-3.5" />}>
            {targets.length === 0 ? (
              <p className="text-xs text-gray-400 italic">
                {policy.target_types.length > 0 ? policy.target_types.join(', ') : 'Applies to everything in this deployment.'}
              </p>
            ) : (
              <div className="space-y-2">
                {targets.map((t, i) => {
                  const key = t && typeof t === 'object' ? Object.keys(t)[0] : undefined;
                  return (
                    <div key={i} className="border border-gray-100 rounded p-2 bg-gray-50">
                      <div className="text-[11px] font-medium text-gray-700 mb-1">{key ? humanizeKey(key) : `Target ${i + 1}`}</div>
                      <KeyValueList obj={key ? t[key] : t} />
                    </div>
                  );
                })}
              </div>
            )}
          </DetailSection>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 flex items-center gap-2">
          <button
            onClick={() => onMute(isMuted ? null : 60 * 60 * 24)}
            disabled={muting || policy.is_code_backed}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-gray-700 border border-gray-200 rounded hover:bg-gray-50 disabled:opacity-40"
          >
            {muting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Clock className="w-3.5 h-3.5" />}
            {isMuted ? 'Unmute' : 'Mute 24h'}
          </button>
          {!policy.is_code_backed && (
            <button
              onClick={onDelete}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-red-600 border border-red-200 rounded hover:bg-red-50"
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete
            </button>
          )}
          <button
            onClick={onEditJson}
            disabled={policy.is_code_backed}
            title={policy.is_code_backed ? "Defined in code -- can't edit here" : 'Edit the raw Dagster+ document directly'}
            className="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-gray-700 border border-gray-200 rounded hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Code2 className="w-3.5 h-3.5" /> Edit as JSON
          </button>
          <button
            onClick={onEditWizard}
            disabled={policy.is_code_backed || decoding}
            title={policy.is_code_backed ? "Defined in code -- can't edit here" : undefined}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {decoding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Pencil className="w-3.5 h-3.5" />} Edit
          </button>
        </div>
      </div>
    </div>
  );
}

function DetailSection({ title, icon, children }: { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <h4 className="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5 flex items-center gap-1">{icon} {title}</h4>
      {children}
    </div>
  );
}

function Badge({ tone, children }: { tone: 'gray' | 'purple' | 'amber'; children: React.ReactNode }) {
  const cls = tone === 'purple' ? 'bg-purple-50 text-purple-600 border-purple-200'
    : tone === 'amber' ? 'bg-amber-50 text-amber-600 border-amber-200'
    : 'bg-gray-100 text-gray-500 border-gray-200';
  return <span className={`text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border ${cls}`}>{children}</span>;
}

// Renders an unknown nested object (notification_service's per-service
// config, alert_targets entries) as a plain key: value list -- Dagster+'s
// document schema has enough union-shaped variants that hand-modeling
// every one isn't worth it just for a read-only summary.
function KeyValueList({ obj }: { obj: any }) {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return <span className="text-xs text-gray-600">{String(obj)}</span>;
  const entries = Array.isArray(obj) ? obj.map((v, i) => [String(i), v] as const) : Object.entries(obj);
  if (entries.length === 0) return <p className="text-xs text-gray-400 italic">—</p>;
  return (
    <dl className="text-xs space-y-0.5">
      {entries.map(([k, v]) => (
        <div key={k} className="flex gap-1.5">
          <dt className="text-gray-500 flex-shrink-0">{humanizeKey(k)}:</dt>
          <dd className="text-gray-800 truncate">
            {v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
