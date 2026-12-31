import { useState, useEffect, useMemo } from 'react';
import { Plus, Trash2, Eye, EyeOff, Save, RefreshCw, Cloud, HardDrive, Loader2, Upload, Download, Edit3, X } from 'lucide-react';
import { pressOutside, useEscape } from '@/hooks/useEscape';
import { envVarsApi, type EnvVariable, type CloudEnvVariable, type CloudSecretScopes, API_BASE } from '@/services/api';
import { notify, confirmDialog } from './Notifications';
import { BringKeysDialog } from './BringKeysDialog';
import { DagsterPlusSignIn, useDagsterPlusSession } from './DagsterPlusSignIn';
import { useProjectStore } from '@/hooks/useProject';
import { useUnsavedChangesStore } from '@/hooks/useUnsavedChanges';

interface EnvVarsManagerProps {
  projectId: string;
}

// A "scope" is either the local .env file or a specific Dagster+ deployment
// (optionally further scoped to a code location).
type LocalScope = { kind: 'local' };
type PlusScope = { kind: 'plus'; deployment: string; codeLocation?: string };
type Scope = LocalScope | PlusScope;

function scopeKey(scope: Scope): string {
  if (scope.kind === 'local') return 'local';
  return `plus:${scope.deployment}:${scope.codeLocation ?? ''}`;
}

function scopeLabel(scope: Scope): string {
  if (scope.kind === 'local') return 'Local (.env)';
  return scope.deployment;
}

function cloudScopeSummary(variable: CloudEnvVariable): string {
  const parts: string[] = [];
  if (variable.scopes.full_deployment_scope) parts.push('Full deployment');
  if (variable.scopes.local_deployment_scope) parts.push('Local');
  if (variable.scopes.all_branch_deployments_scope) parts.push('All branches');
  if (variable.scopes.specific_branch_deployment_scope) parts.push(`Branch: ${variable.scopes.specific_branch_deployment_scope}`);
  const scopeText = parts.length > 0 ? parts.join(', ') : 'Unscoped';
  return variable.location_names.length > 0 ? `${scopeText} · ${variable.location_names.join(', ')}` : scopeText;
}

interface ScopeState {
  loading: boolean;
  loaded: boolean;
  saving: boolean;
  hasChanges: boolean;
  error: string | null;
  variables: EnvVariable[];
  /** The names that were in the file when it was read. */
  read?: string[];
}

const emptyScopeState: ScopeState = {
  loading: false,
  loaded: false,
  saving: false,
  hasChanges: false,
  error: null,
  variables: [],
};

/** Local keys that were changed and not saved yet, by project: picking another page takes this one away. */
const unsavedKeys = new Map<string, ScopeState>();

export function EnvVarsManager({ projectId }: EnvVarsManagerProps) {
  // A Dagster+ project has no .env file on this computer: its keys are the deployment's.
  const plus = useProjectStore((s) => (s.currentProject?.is_dagster_plus ? s.currentProject.dagster_plus_deployment : null));
  const [activeScope, setActiveScope] = useState<Scope>(plus ? { kind: 'plus', deployment: plus } : { kind: 'local' });
  /** The values somebody asked to see. */
  const [seen, setSeen] = useState<Record<string, string>>({});
  const [scopeData, setScopeData] = useState<Record<string, ScopeState>>(() => { const kept = unsavedKeys.get(projectId); return (kept ? { local: kept } : {}) as Record<string, ScopeState>; });
  const [maskedValues, setMaskedValues] = useState<Set<string>>(new Set());
  const [availableDeployments, setAvailableDeployments] = useState<string[]>([]);
  const [dagsterPlusAuthed, setDagsterPlusAuthed] = useState<boolean>(false);
  const [sendsFromHere, setSendsFromHere] = useState(false);
  const [sending, setSending] = useState(false);
  const [bringing, setBringing] = useState<string | null>(null);
  const { session } = useDagsterPlusSession();
  // Dagster+ secrets are each their own entity with their own scope (see
  // CloudSecretScopes) -- they don't fit the "collect edits, bulk Save"
  // flow the table below uses for local .env, so cloud scopes get their own dedicated create/edit modal
  // instead of inline-editable rows.
  const [cloudSecretEditor, setCloudSecretEditor] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; variable: CloudEnvVariable }
    | null
  >(null);
  const [cloudSecretSaving, setCloudSecretSaving] = useState(false);
  const setDirty = useUnsavedChangesStore((s) => s.setDirty);
  useEffect(() => {
    if (scopeData.local?.hasChanges) unsavedKeys.set(projectId, { ...scopeData.local, saving: false, loading: false });
    else unsavedKeys.delete(projectId);
    setDirty('envVars', unsavedKeys.size > 0);
  }, [scopeData, setDirty, projectId]);

  const activeKey = scopeKey(activeScope);
  const activeState = scopeData[activeKey] ?? emptyScopeState;
  const isCloudScope = activeScope.kind === 'plus';
  const deployment = activeScope.kind === 'plus' ? activeScope.deployment : undefined;

  const updateActive = (patch: Partial<ScopeState>) => {
    setScopeData((prev) => ({
      ...prev,
      [activeKey]: { ...(prev[activeKey] ?? emptyScopeState), ...patch },
    }));
  };

  // The deployments, again after a sign-in.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/env/${projectId}/dagster-plus-scope`);
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        setAvailableDeployments(data.deployments || []);
        setDagsterPlusAuthed(!!data.authenticated);
        setSendsFromHere(!!data.sends_from_here);
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, session?.signed_in, session?.organization]);

  // The "Local" tab is always shown first (see `tabs` below), but a pure
  // Dagster+ connection (no local repo at all) has no .env to edit -- its
  // load fails, same as it always has. Once we know it failed AND there's
  // a real Dagster+ deployment to show instead, switch there automatically
  // rather than leaving the user parked on a tab that can only ever error.
  useEffect(() => {
    if (plus) setActiveScope({ kind: 'plus', deployment: plus });
    setSeen({});
  }, [plus]);
  useEffect(() => {
    if (activeScope.kind !== 'local') return;
    if (!scopeData['local']?.error) return;
    if (availableDeployments.length === 0) return;
    setActiveScope({ kind: 'plus', deployment: availableDeployments[0] });
  }, [scopeData, availableDeployments, activeScope.kind]);

  const handleSendKeys = async () => {
    if (!deployment) return;
    setSending(true);
    try {
      const { keys, location_name } = await envVarsApi.keys(projectId);
      const names = keys.filter((k) => k.filled_in).map((k) => k.name);
      if (!location_name) { notify.info('Publish this project to Dagster+ first. Its keys can go along then.'); return; }
      if (!names.length) { notify.info('This project has no filled-in keys to send.'); return; }
      const ok = await confirmDialog(`${names.join(', ')} will be saved in ${deployment}, for "${location_name}" only. Keys that are there already stay as they are.`, { title: "Send this project's keys to Dagster+?", confirmLabel: 'Send them' });
      if (!ok) return;
      const r = await envVarsApi.sendKeys(projectId, { deployment, location_name });
      if (r.problem) notify.error(`${r.still_needed.join(', ')}: ${r.problem}`);
      else notify.success(r.sent.length ? `Sent ${r.sent.join(', ')}.` : 'They were all there already.');
      await loadScope(activeScope);
    } catch (err: any) {
      notify.problem(err, { title: "The keys weren't sent" });
    } finally {
      setSending(false);
    }
  };

  // Back on this page with unsaved changes: keys another page has added to the file meanwhile belong in the list, or saving
  // would take them out.
  useEffect(() => {
    const kept = unsavedKeys.get(projectId);
    if (!kept) return;
    envVarsApi.get(projectId).then(({ variables }) => {
      setScopeData((prev) => {
        const have = new Set([...prev.local.variables.map((v) => v.key), ...(kept.read ?? [])]);
        const added = variables.filter((v) => !have.has(v.key));
        return added.length ? { ...prev, local: { ...prev.local, variables: [...prev.local.variables, ...added], read: [...(kept.read ?? []), ...added.map((v) => v.key)] } } : prev;
      });
    }).catch(() => { /* the list still shows what was typed */ });
  }, [projectId]);

  // Load whichever scope is active if it hasn't been loaded yet.
  useEffect(() => {
    if (activeState.loaded || activeState.loading) return;
    loadScope(activeScope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey]);

  const loadScope = async (scope: Scope) => {
    const key = scopeKey(scope);
    setScopeData((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? emptyScopeState), loading: true, error: null },
    }));
    try {
      let vars: EnvVariable[] = [];
      if (scope.kind === 'local') {
        const response = await envVarsApi.get(projectId);
        vars = response.variables;
      } else {
        const res = await fetch(`${API_BASE}/env/${projectId}/scoped-fetch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deployment: scope.deployment,
            code_location: scope.codeLocation || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || 'Fetch failed');
        vars = data.variables || [];
      }

      // Mask sensitive values by default.
      setMaskedValues((prev) => {
        const next = new Set(prev);
        vars.filter((v) => v.is_sensitive).forEach((v) => next.add(`${key}:${v.key}`));
        return next;
      });

      setScopeData((prev) => ({
        ...prev,
        [key]: {
          ...emptyScopeState,
          loading: false,
          loaded: true,
          variables: vars,
          read: vars.map((v) => v.key),
        },
      }));
    } catch (err: any) {
      setScopeData((prev) => ({
        ...prev,
        [key]: {
          ...(prev[key] ?? emptyScopeState),
          loading: false,
          error: err?.response?.data?.detail || err?.message || 'Your keys could not be loaded.',
        },
      }));
    }
  };

  const handleReload = async () => {
    if (activeState.hasChanges && !(await confirmDialog("What you changed here isn't saved yet. Reload and lose it?", { title: 'Not saved yet', destructive: true, confirmLabel: 'Reload' }))) return;
    await loadScope(activeScope);
  };

  const handleAddVariable = () => {
    updateActive({
      variables: [...activeState.variables, { key: '', value: '', is_sensitive: false }],
      hasChanges: true,
    });
  };

  const handleRemoveVariable = (index: number) => {
    updateActive({
      variables: activeState.variables.filter((_, i) => i !== index),
      hasChanges: true,
    });
  };

  const handleUpdateVariable = (index: number, field: keyof EnvVariable, value: string | boolean) => {
    const next = [...activeState.variables];
    next[index] = { ...next[index], [field]: value };
    updateActive({ variables: next, hasChanges: true });
    // Hidden goes by name: a new name must not show the value.
    const [was, now] = [activeState.variables[index].key, next[index].key];
    if (was !== now) setMaskedValues((prev) => {
      const masks = new Set(prev);
      if (masks.has(`${activeKey}:${was}`)) masks.add(`${activeKey}:${now}`);
      else masks.delete(`${activeKey}:${now}`);
      return masks;
    });
  };

  const toggleMask = (variableKey: string) => {
    const cacheKey = `${activeKey}:${variableKey}`;
    setMaskedValues((prev) => {
      const next = new Set(prev);
      if (next.has(cacheKey)) next.delete(cacheKey);
      else next.add(cacheKey);
      return next;
    });
  };

  const see = async (variable: CloudEnvVariable) => {
    if (seen[variable.id] !== undefined) return setSeen(({ [variable.id]: _, ...rest }) => rest);
    try {
      const value = await envVarsApi.cloudSecretValue(projectId, variable.id, deployment);
      setSeen((s) => ({ ...s, [variable.id]: value }));
    } catch (err: any) {
      notify.error(err?.response?.data?.detail || err?.message || 'The value could not be loaded.');
    }
  };

  const handleSave = async () => {
    // Validate.
    for (const v of activeState.variables) {
      if (!v.key.trim()) {
        updateActive({ error: 'Every key needs a name.' });
        return;
      }
    }

    updateActive({ saving: true, error: null });
    try {
      await envVarsApi.update(projectId, activeState.variables);
      notify.success('Saved.');
      // Typed on while it was being saved: that part still has to be.
      setScopeData((prev) => ({ ...prev, local: { ...prev.local, saving: false, hasChanges: prev.local.variables !== activeState.variables } }));
    } catch (err: any) {
      updateActive({
        saving: false,
        error: err?.response?.data?.detail || err?.message || 'Your keys were not saved.',
      });
    }
  };

  const handleCloudSecretSave = async (key: string, value: string | null, scopes: CloudSecretScopes, locationNames: string[]) => {
    setCloudSecretSaving(true);
    try {
      const result = cloudSecretEditor?.mode === 'edit'
        ? await envVarsApi.updateCloudSecret(projectId, cloudSecretEditor.variable.id, key, value, scopes, locationNames, deployment)
        : await envVarsApi.createCloudSecret(projectId, key, value ?? '', scopes, locationNames, deployment);
      updateActive({ variables: result.variables });
      // Re-mask sensitive values by default, same as the initial load does.
      setMaskedValues((prev) => {
        const next = new Set(prev);
        result.variables.filter((v) => v.is_sensitive).forEach((v) => next.add(`${activeKey}:${v.key}`));
        return next;
      });
      setCloudSecretEditor(null);
      setSeen({});
      notify.success(`Saved "${key}".`);
    } catch (err: any) {
      notify.error(err?.response?.data?.detail || err?.message || 'Failed to save secret.');
    } finally {
      setCloudSecretSaving(false);
    }
  };

  const handleCloudSecretDelete = async (variable: CloudEnvVariable) => {
    const ok = await confirmDialog(`Delete "${variable.key}" from Dagster+? This deletes it directly -- there's no undo.`, { title: 'Delete secret', destructive: true });
    if (!ok) return;
    try {
      const result = await envVarsApi.deleteCloudSecret(projectId, variable.id, deployment);
      updateActive({ variables: result.variables });
      notify.success(`Deleted "${variable.key}".`);
    } catch (err: any) {
      notify.error(err?.response?.data?.detail || err?.message || 'Failed to delete secret.');
    }
  };

  // Tabs to render: Local + one per deployment.
  const tabs: Scope[] = useMemo(() => {
    if (plus) return [{ kind: 'plus', deployment: plus }];
    const t: Scope[] = [{ kind: 'local' }];
    for (const d of availableDeployments) {
      t.push({ kind: 'plus', deployment: d });
    }
    return t;
  }, [availableDeployments, plus]);

  return (
    <div className="h-full flex flex-col bg-gray-50">
      {/* Scope tabs */}
      <div className="bg-white border-b border-gray-200 flex items-center overflow-x-auto">
        {tabs.map((scope) => {
          const key = scopeKey(scope);
          const isActive = key === activeKey;
          const Icon = scope.kind === 'local' ? HardDrive : Cloud;
          return (
            <button
              key={key}
              onClick={() => setActiveScope(scope)}
              className={`flex items-center gap-2 px-4 py-3 text-sm border-b-2 transition-colors whitespace-nowrap ${
                isActive
                  ? 'border-primary text-primary'
                  : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{scopeLabel(scope)}</span>
              {scope.kind === 'plus' && (
                <span className="text-[10px] uppercase tracking-wider text-gray-400">Dagster+</span>
              )}
            </button>
          );
        })}
        {!plus && !dagsterPlusAuthed && (
          <div className="ml-auto mr-4"><DagsterPlusSignIn compact /></div>
        )}
      </div>

      {/* Action bar */}
      <div className="bg-white border-b border-gray-200 px-4 py-2 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 text-xs text-gray-500">
          {activeScope.kind === 'local' ? (
            <>Editing <code className="bg-gray-100 px-1 rounded">.env</code> — read by <code className="bg-gray-100 px-1 rounded">dagster dev</code></>
          ) : (
            <>
              The keys saved in Dagster+, in <code className="bg-gray-100 px-1 rounded">{activeScope.deployment}</code>
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => void handleReload()}
            disabled={activeState.loading}
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${activeState.loading ? 'animate-spin' : ''}`} />
            <span>Reload</span>
          </button>
          {isCloudScope && sendsFromHere && (
            <button onClick={() => void handleSendKeys()} disabled={sending || activeState.loading}
              className="flex items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent disabled:opacity-50">
              {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Send this project's keys
            </button>
          )}
          {!plus && dagsterPlusAuthed && availableDeployments.length > 0 && (
            <button onClick={() => setBringing(deployment ?? availableDeployments.find((d) => d === localStorage.getItem('dd-keys-from')) ?? availableDeployments[0])} disabled={activeState.loading}
              className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              <Download className="h-4 w-4" /> {isCloudScope ? 'Copy keys to this project' : 'Copy keys from Dagster+'}
            </button>
          )}
          {/* A Dagster+ secret is saved by itself in the window below, so there is nothing to save here. */}
          {!isCloudScope && (
            <button
              onClick={handleSave}
              disabled={activeState.saving || !activeState.hasChanges || activeState.loading}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
              title="Save to .env file"
            >
              <Save className="w-4 h-4" />
              <span>
                {activeState.saving ? 'Saving…' : 'Save'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Error banner */}
      {activeState.error && (
        <div className="mx-4 mt-3 p-3 bg-red-50 border border-red-200 rounded-md">
          <p className="text-sm text-red-800 whitespace-pre-wrap">{activeState.error}</p>
        </div>
      )}

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6 pb-8">
        {activeState.loading && !activeState.loaded ? (
          <div className="flex items-center justify-center h-64 text-gray-500 text-sm">
            <RefreshCw className="w-5 h-5 mr-2 animate-spin" />
            Loading…
          </div>
        ) : isCloudScope ? (
          <div className="bg-white rounded-lg border border-gray-200">
            <div className="grid grid-cols-12 gap-4 px-4 py-3 bg-gray-50 border-b border-gray-200 font-medium text-xs text-gray-700 uppercase tracking-wider">
              <div className="col-span-3">Name</div>
              <div className="col-span-4">Value</div>
              <div className="col-span-3">Used in</div>
              <div className="col-span-2 text-right">Actions</div>
            </div>
            {activeState.variables.length === 0 ? (
              <div className="p-8 text-center text-gray-500">
                <p>No saved keys in this deployment yet.</p>
                <p className="text-sm mt-2">Press "New key" to add one.</p>
              </div>
            ) : (
              <div className="divide-y divide-gray-200">
                {(activeState.variables as CloudEnvVariable[]).map((variable) => (
                  <div key={variable.id} className="grid grid-cols-12 gap-4 px-4 py-3 items-center">
                    <div className="col-span-3 font-mono text-sm text-gray-900 truncate">{variable.key}</div>
                    <div className="col-span-4">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm text-gray-700 truncate">
                          {seen[variable.id] ?? '••••••••'}
                        </span>
                        <button
                          onClick={() => void see(variable)}
                          disabled={!variable.can_view}
                          className="text-gray-400 hover:text-gray-600 flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                          title={!variable.can_view ? "You don't have permission to see this value" : seen[variable.id] === undefined ? 'Show value' : 'Hide value'}
                        >
                          {seen[variable.id] === undefined ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>
                    <div className="col-span-3 text-xs text-gray-500">{cloudScopeSummary(variable)}</div>
                    <div className="col-span-2 flex items-center justify-end space-x-1">
                      <button
                        onClick={() => variable.can_edit && setCloudSecretEditor({ mode: 'edit', variable })}
                        disabled={!variable.can_edit}
                        className="p-2 text-blue-600 hover:bg-blue-50 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                        title={variable.can_edit ? 'Edit' : "No permission to edit"}
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => variable.can_edit && handleCloudSecretDelete(variable)}
                        disabled={!variable.can_edit}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-md transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                        title={variable.can_edit ? 'Delete' : "No permission to delete"}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="px-4 py-2 bg-gray-50 border-t border-gray-200">
              <button
                onClick={() => setCloudSecretEditor({ mode: 'create' })}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-sm text-primary hover:bg-primary/5 rounded-md transition-colors"
              >
                <Plus className="w-4 h-4" />
                <span>New key</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="bg-white rounded-lg border border-gray-200">
            {/* Table header */}
            <div className="grid grid-cols-12 gap-4 px-4 py-3 bg-gray-50 border-b border-gray-200 font-medium text-xs text-gray-700 uppercase tracking-wider">
              <div className="col-span-4">Variable Name</div>
              <div className="col-span-6">Value</div>
              <div className="col-span-2 text-right">Actions</div>
            </div>

            {activeState.variables.length === 0 ? (
              <div className="p-8 text-center text-gray-500">
                <p>No environment variables in this scope.</p>
                <p className="text-sm mt-2">Click "Add variable" to create one.</p>
              </div>
            ) : (
              <div className="divide-y divide-gray-200">
                {activeState.variables.map((variable, index) => (
                  <div key={index} className="grid grid-cols-12 gap-4 px-4 py-3 items-center">
                    <div className="col-span-4">
                      <input
                        type="text"
                        value={variable.key}
                        onChange={(e) => handleUpdateVariable(index, 'key', e.target.value)}
                        placeholder="VARIABLE_NAME"
                        className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary font-mono text-sm"
                      />
                    </div>
                    <div className="col-span-6">
                      <div className="relative">
                        <input
                          type={maskedValues.has(`${activeKey}:${variable.key}`) && variable.is_sensitive ? 'password' : 'text'}
                          value={variable.value}
                          onChange={(e) => handleUpdateVariable(index, 'value', e.target.value)}
                          placeholder="value"
                          className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary font-mono text-sm pr-10"
                        />
                        {variable.is_sensitive && (
                          <button
                            onClick={() => toggleMask(variable.key)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                            title={maskedValues.has(`${activeKey}:${variable.key}`) ? 'Show value' : 'Hide value'}
                          >
                            {maskedValues.has(`${activeKey}:${variable.key}`) ? (
                              <Eye className="w-4 h-4" />
                            ) : (
                              <EyeOff className="w-4 h-4" />
                            )}
                          </button>
                        )}
                      </div>
                      {variable.is_sensitive && (
                        <p className="text-xs text-amber-600 mt-1">Sensitive value — handle with care</p>
                      )}
                    </div>
                    <div className="col-span-2 flex items-center justify-end space-x-2">
                      <button
                        onClick={() => handleRemoveVariable(index)}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-md transition-colors"
                        title="Remove variable"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="px-4 py-2 bg-gray-50 border-t border-gray-200">
              <button
                onClick={handleAddVariable}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-sm text-primary hover:bg-primary/5 rounded-md transition-colors"
              >
                <Plus className="w-4 h-4" />
                <span>Add variable</span>
              </button>
            </div>
          </div>
        )}

        {/* About */}
        <div className="mt-6 mb-4 p-4 bg-blue-50 border border-blue-200 rounded-md">
          <h3 className="text-sm font-medium text-blue-900 mb-2">About environment variables</h3>
          <ul className="text-sm text-blue-800 space-y-1">
            {plus ? <li>• These are the deployment's own keys. A change here counts for everything that runs there.</li> : <>
            <li>• <strong>Local</strong> tab edits the <code className="bg-white px-1 rounded">.env</code> file at the project root (loaded by <code className="bg-white px-1 rounded">dagster dev</code> / <code className="bg-white px-1 rounded">dg dev</code>)</li>
            <li>• Each <strong>Dagster+</strong> tab shows that deployment's env vars. Changing one place does <em>not</em> change the others.</li>
            <li>• To work here with the same databases, buckets and AI keys, copy them from Dagster+.</li></>}
            <li>• Sensitive keys (containing "password", "secret", "key", "token") are masked in the UI</li>
            <li>
              •{' '}
              <a
                href="https://docs.dagster.io/deployment/dagster-plus/full-deployments/managing-environment-variables"
                target="_blank"
                rel="noreferrer"
                className="underline hover:no-underline font-medium"
              >
                Docs: Dagster+ environment variables
              </a>
            </li>
          </ul>
        </div>
      </div>

      {bringing && (
        <BringKeysDialog projectId={projectId} deployments={availableDeployments} first={bringing} onClose={() => setBringing(null)}
          onCopied={(names) => {
            setBringing(null);
            notify.success(`Copied ${names.length === 1 ? names[0] : `${names.length} keys`} to this project’s .env.`);
            // What was typed and not saved stays, with the copied ones next to it.
            void envVarsApi.get(projectId).then(({ variables }) => {
              setMaskedValues((prev) => new Set([...prev, ...variables.filter((v) => v.is_sensitive || names.includes(v.key)).map((v) => `local:${v.key}`)]));
              setScopeData((prev) => {
                const was = prev.local ?? emptyScopeState;
                const now = was.hasChanges ? [...was.variables.filter((v) => !names.includes(v.key)), ...variables.filter((v) => names.includes(v.key))] : variables;
                return { ...prev, local: { ...was, loaded: true, variables: now, read: variables.map((v) => v.key) } };
              });
            }).catch(() => { /* Reload shows them */ });
          }} />
      )}

      {cloudSecretEditor && (
        <CloudSecretEditorModal
          initial={cloudSecretEditor.mode === 'edit' ? cloudSecretEditor.variable : null}
          saving={cloudSecretSaving}
          onCancel={() => setCloudSecretEditor(null)}
          onSave={handleCloudSecretSave}
        />
      )}
    </div>
  );
}

function CloudSecretEditorModal({
  initial,
  saving,
  onCancel,
  onSave,
}: {
  initial: CloudEnvVariable | null;
  saving: boolean;
  onCancel: () => void;
  onSave: (key: string, value: string | null, scopes: CloudSecretScopes, locationNames: string[]) => void;
}) {
  const [key, setKey] = useState(initial?.key ?? '');
  const [value, setValue] = useState('');
  const [fullDeployment, setFullDeployment] = useState(initial?.scopes.full_deployment_scope ?? true);
  const [allBranches, setAllBranches] = useState(initial?.scopes.all_branch_deployments_scope ?? false);
  const [localDeployment, setLocalDeployment] = useState(initial?.scopes.local_deployment_scope ?? false);
  const [specificBranch, setSpecificBranch] = useState(initial?.scopes.specific_branch_deployment_scope ?? '');
  const [locations, setLocations] = useState(initial?.location_names.join(', ') ?? '');

  const close = () => { if (!saving) onCancel(); };
  useEscape(close);

  const handleSubmit = () => {
    if (!key.trim()) {
      notify.error('Name is required.');
      return;
    }
    if (!fullDeployment && !allBranches && !localDeployment && !specificBranch.trim()) {
      notify.error('Pick at least one scope.');
      return;
    }
    onSave(
      key.trim(),
      initial && !value ? null : value,
      {
        full_deployment_scope: fullDeployment,
        all_branch_deployments_scope: allBranches,
        local_deployment_scope: localDeployment,
        specific_branch_deployment_scope: specificBranch.trim() || null,
      },
      locations.split(',').map((l) => l.trim()).filter(Boolean),
    );
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-[110] flex items-center justify-center p-4" {...pressOutside(close)}>
      <div className="bg-white rounded-lg shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between">
          <h3 className="text-base font-semibold text-gray-900">{initial ? 'Change key' : 'New key'}</h3>
          <button onClick={onCancel} aria-label="Close" className="text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
        </div>
        <div className="px-6 py-4 space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Name</label>
            <input
              type="text"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              disabled={!!initial}
              placeholder="VARIABLE_NAME"
              className="w-full px-3 py-2 border border-gray-300 rounded-md font-mono text-sm disabled:bg-gray-50 disabled:text-gray-500"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Value</label>
            <input
              type="text"
              value={value}
              placeholder={initial ? 'Leave empty to keep the value it has' : undefined}
              onChange={(e) => setValue(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-md font-mono text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Scope</label>
            <div className="space-y-1.5">
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={fullDeployment} onChange={(e) => setFullDeployment(e.target.checked)} />
                Full deployment
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={localDeployment} onChange={(e) => setLocalDeployment(e.target.checked)} />
                Local deployments
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={allBranches} onChange={(e) => setAllBranches(e.target.checked)} />
                All branch deployments
              </label>
              <div className="flex items-center gap-2">
                <span className="text-sm text-gray-700 whitespace-nowrap">Specific branch:</span>
                <input
                  type="text"
                  value={specificBranch}
                  onChange={(e) => setSpecificBranch(e.target.value)}
                  placeholder="(none)"
                  className="flex-1 px-2 py-1 border border-gray-300 rounded text-sm"
                />
              </div>
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Code locations (optional, comma-separated -- blank applies to all)</label>
            <input
              type="text"
              value={locations}
              onChange={(e) => setLocations(e.target.value)}
              placeholder="my_code_location, other_location"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
            />
          </div>
        </div>
        <div className="px-6 py-3 border-t border-gray-200 flex justify-end gap-2">
          <button onClick={onCancel} disabled={saving} className="px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 rounded-md disabled:opacity-50">
            Cancel
          </button>
          <button onClick={handleSubmit} disabled={saving} className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 flex items-center gap-1.5">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
