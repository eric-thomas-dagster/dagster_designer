import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { X, FileEdit, Trash2, Loader2, Layers, ExternalLink, GitPullRequest, Settings, Play, Cloud, RefreshCw, Radio, Square } from 'lucide-react';
import { draftsApi, previewApi, promotionApi, SANDBOX_LOCATION_NAME, type Draft } from '@/services/api';
import { CopyCompare } from './CopyCompare';
import { notify } from './Notifications';
import { PromotionSettingsModal } from './PromotionSettingsModal';
import { PromoteTargetDialog } from './PromoteTargetDialog';
import { plainName } from '@/lib/componentGroups';
import { usePreviews } from '@/hooks/usePreviews';
import { useRemotePreviews } from '@/hooks/useRemotePreviews';

/**
 * DraftsPanel — a side drawer listing all component drafts authored
 * against this project. Each row shows the target location + component
 * type + a preview of the YAML attributes.
 *
 * M2a: read + delete + (view attributes). Editing + promoting come in
 * later milestones.
 */
interface DraftsPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  refreshKey?: number;                // bump to force reload
  /** Fired when the drawer mutates the drafts list (delete, promote).
   *  Lets the App header bump its badge count without polling. */
  onDraftsChanged?: () => void;
}

/** Whether the pull request's own copy on Dagster+ is ready to try. Asks again while it is being built. */
function BranchCopy({ projectId, draftId, pullRequest, agent }: { projectId: string; draftId: string; pullRequest: string; /** It changes an agent, which can be run there from here. */ agent?: boolean }) {
  const { data, error } = useQuery({
    queryKey: ['draft-progress', projectId, draftId, pullRequest],
    queryFn: () => draftsApi.progress(projectId, draftId),
    refetchInterval: (q) => (['waiting', 'building', 'starting'].includes(q.state.data?.state ?? '') ? 15_000 : false),
  });
  if (error) return <p className="mt-2 text-xs text-gray-500">Could not see how this is going: {(error as any)?.response?.data?.detail ?? (error as Error).message}</p>;
  if (!data || data.state === 'merged' || data.state === 'closed') return null;
  const link = 'underline text-primary';
  if (data.state === 'ready') return <><p className="mt-2 text-xs text-emerald-800">It runs. <a className={link} href={data.open} target="_blank" rel="noreferrer">Try it on Dagster+</a>, then merge the pull request to make it live.</p>{agent && <CopyCompare projectId={projectId} draftId={draftId} />}</>;
  if (data.state === 'failed') {
    return (
      <div className="mt-2 text-xs text-red-700">
        <p>It doesn't run yet, so don't merge it. {data.details && <a className={link} href={data.details} target="_blank" rel="noreferrer">See what happened</a>}</p>
        {data.reason && <p className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words text-gray-700">{data.reason}</p>}
      </div>
    );
  }
  return <p className="mt-2 flex items-center gap-1.5 text-xs text-gray-600"><Loader2 className="h-3 w-3 animate-spin" /> {data.state === 'waiting' ? 'Waiting for GitHub to start…' : data.state === 'starting' ? 'The copy is built. Waiting for Dagster+ to start it, which can take several minutes…' : 'Building a copy on Dagster+ to try it in…'}</p>;
}

export function DraftsPanel({ open, onOpenChange, projectId, refreshKey, onDraftsChanged }: DraftsPanelProps) {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Promote with no repo for the draft's code location yet: ask where the PR goes, then promote.
  const [targetAsk, setTargetAsk] = useState<{ draftId: string; org: string; location: string; hasToken: boolean; suggestedRepo?: string | null; then: 'promote' | 'preview' } | null>(null);
  const { forDraft: previewForDraft, refresh: refreshPreviews } = usePreviews(open ? projectId : null);
  const {
    previews: remotePreviews,
    forDraft: remotePreviewForDraft,
    refresh: refreshRemotePreviews,
  } = useRemotePreviews(open ? projectId : null);
  const [bootingKey, setBootingKey] = useState<string | null>(null);
  const [bootingRemoteKey, setBootingRemoteKey] = useState<string | null>(null);
  const [syncingKey, setSyncingKey] = useState<string | null>(null);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);

  // Live PR state per promoted draft. GitHub can move a PR to
  // closed / merged / deleted without Designer knowing, so the local
  // `status='promoted'` flag on the draft becomes stale. We refresh on
  // open + when the user hits Refresh, then let the row-render swap
  // "Open PR" ↔ "Re-promote" based on the actual state.
  type PRStateInfo = Awaited<ReturnType<typeof promotionApi.prStatus>>['statuses'][string];
  const [prStatuses, setPrStatuses] = useState<Record<string, PRStateInfo>>({});
  const [refreshingPr, setRefreshingPr] = useState(false);

  const refreshPrStatuses = async () => {
    setRefreshingPr(true);
    try {
      const r = await promotionApi.prStatus(projectId);
      setPrStatuses(r.statuses || {});
    } catch (e) {
      // Non-fatal — leave the last known state visible.
      console.warn('[drafts] pr-status refresh failed:', e);
    } finally {
      setRefreshingPr(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError(null);
    draftsApi.list(projectId)
      .then((r) => {
        if (!alive) return;
        // Guard: only pending-PR items belong here. Sandbox authorings
        // are real files, not drafts — the modal never writes them here,
        // but this filter protects against stale rows just in case.
        setDrafts(r.drafts.filter((d) => d.location_name !== SANDBOX_LOCATION_NAME));
        // Kick off a live-state refresh for promoted drafts. Best-effort.
        refreshPrStatuses();
      })
      .catch((e) => { if (alive) setError(e?.message || String(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, projectId, refreshKey]);

  const handleDelete = async (draftId: string) => {
    try {
      await draftsApi.remove(projectId, draftId);
      setDrafts((d) => d.filter((x) => x.id !== draftId));
      onDraftsChanged?.();
      notify.success('Draft deleted');
    } catch (e: any) {
      notify.error(`Failed to delete: ${e?.message || String(e)}`);
    }
  };

  const handlePromote = async (draftId: string) => {
    setPromotingId(draftId);
    try {
      const info = await draftsApi.promoteInfo(projectId, draftId).catch(() => null);
      if (info && (!info.mapping || info.has_token === false)) {
        setTargetAsk({
          draftId,
          org: info.org ?? '',
          location: info.location_name ?? drafts.find((x) => x.id === draftId)?.location_name ?? '',
          hasToken: !!info.has_token,
          suggestedRepo: info.suggested_repo,
          then: 'promote',
        });
        return;
      }
      const r = await draftsApi.promote(projectId, draftId);
      // Mark row as promoted in-place so the UI updates without a refetch.
      setDrafts((d) => d.map((x) => (
        x.id === draftId ? { ...x, status: 'promoted', promoted_pr_url: r.pr_url } : x
      )));
      const bits = ['Pull request opened. Dagster+ is building a copy to try your change in, often in 5 to 10 minutes the first time.'];
      if (r.library) bits.push(r.library);
      if (r.cleared_state?.cleared) {
        bits.push(`Preview state cleared from ${r.cleared_state.deployment} — the PR branch is now the single source of truth.`);
      } else if (r.cleared_state && !r.cleared_state.cleared) {
        bits.push(`⚠ Could not clear preview state (${r.cleared_state.reason || 'unknown'}). Delete manually to avoid duplicate-definition errors on merge.`);
      }
      if (r.rewrote_type) {
        bits.push(`Rewrote defs.yaml type from ${r.rewrote_type.from} → ${r.rewrote_type.to} (state-registry form vs. Python import path).`);
      }
      // Design-doc §7 pre-promote environment check. Only surface when
      // there are actual gaps — a clean match is silent so we don't
      // clutter the toast on the happy path.
      if (r.resource_check?.checked && (r.resource_check.missing?.length ?? 0) > 0) {
        const gaps = r.resource_check.missing!.map((m) => m.service).join(', ');
        bits.push(
          `⚠ Environment check: target location doesn't appear to have resource${r.resource_check.missing!.length === 1 ? '' : 's'} for [${gaps}]. ` +
          `The PR will still open, but the location may fail to load until the required ${r.resource_check.missing!.length === 1 ? 'resource is' : 'resources are'} configured on the deployment.`,
        );
      }
      notify.success(bits.join(' · '));
      window.open(r.pr_url, '_blank');
      // Kick a live-state refresh so the button flips to "Open PR" (or
      // whatever the actual GitHub state is) without needing a redraw.
      refreshPrStatuses();
      onDraftsChanged?.();
    } catch (e: any) {
      const detail: string = e?.response?.data?.detail || e?.message || String(e);
      // Auto-open the settings modal when the failure is specifically
      // a missing GitHub token — cheaper than making the user hunt for
      // the gear icon.
      if (/GitHub token/i.test(detail) || /no token/i.test(detail)) {
        notify.error('Opening a pull request needs a GitHub token. Add it here first.');
        setSettingsOpen(true);
      } else {
        notify.error(`Could not open the pull request: ${detail}`);
      }
    } finally {
      setPromotingId(null);
    }
  };

  const handlePreview = async (d: Draft) => {
    if (!d.deployment_name) return;
    // Local preview clones the location's repo: with no repo for it yet, ask first (same prompt as Promote).
    const info = await draftsApi.promoteInfo(projectId, d.id).catch(() => null);
    if (info && (!info.mapping || info.has_token === false)) {
      setTargetAsk({
        draftId: d.id, org: info.org ?? '', location: info.location_name ?? d.location_name,
        hasToken: !!info.has_token, suggestedRepo: info.suggested_repo, then: 'preview',
      });
      return;
    }
    const key = `${d.deployment_name}::${d.location_name}`;
    setBootingKey(key);
    const showTokenGate = (detail: string) => {
      notify.error('Local preview needs a GitHub PAT to clone your repo. Opening GitHub integration…');
      setSettingsOpen(true);
      console.warn('[preview] token gate:', detail);
    };
    try {
      const state = await previewApi.boot(projectId, d.deployment_name, d.location_name);
      if (state.status === 'ready' && state.webserver_url) {
        notify.success(`Preview ready — opening ${state.webserver_url}`);
        window.open(state.webserver_url, '_blank');
      } else if (state.error) {
        // Local preview clones the target repo — same GitHub PAT
        // dependency as promote. Mirror the "auto-open settings" fallback
        // so the user gets nudged instead of hitting a dead-end toast.
        if (/GitHub token/i.test(state.error) || /no token/i.test(state.error)) {
          showTokenGate(state.error);
        } else {
          notify.error(`Preview failed: ${state.error}`);
        }
      } else {
        notify.info(`Preview status: ${state.status}`);
      }
      refreshPreviews();
    } catch (e: any) {
      const detail: string = e?.response?.data?.detail || e?.message || String(e);
      if (/GitHub token/i.test(detail) || /no token/i.test(detail)) {
        showTokenGate(detail);
      } else {
        notify.error(`Preview failed: ${detail}`);
      }
    } finally {
      setBootingKey(null);
    }
  };

  // Format installer-driven side effects (added / already-present /
  // no-installer / error) as toast lines. Called from both Sync and
  // Cloud handlers so users see when a community component was
  // installed on the target via the installer state-mutation path
  // rather than by their draft directly.
  const _addInstallerToastLines = (
    actions: Array<{ action: string; catalog_id: string; message: string }> | undefined,
    bits: string[],
  ) => {
    for (const a of (actions ?? [])) {
      if (a.action === 'added') {
        bits.push(`✨ Installed '${a.catalog_id}' on the BD via community_component_installer — no PR needed.`);
      } else if (a.action === 'no-installer') {
        bits.push(`⚠ '${a.catalog_id}' isn't loaded on the target and no community_component_installer is present. Promote first to install it, or add the installer via a PR.`);
      } else if (a.action === 'error') {
        bits.push(`⚠ Installer update for '${a.catalog_id}' failed: ${a.message}`);
      }
      // action === 'already-present' → stay silent (nothing changed).
    }
  };

  const handleRemotePreview = async (d: Draft) => {
    if (!d.deployment_name) return;
    const key = `${d.deployment_name}::${d.location_name}`;
    setBootingRemoteKey(key);
    // Pre-warmed via draft-save fire-and-forget when the target is a
    // long-lived deployment, so this often completes in ~1s. Branch
    // targets use the fast path (also ~1s). Slow path only when the
    // pre-warm hasn't finished + target is long-lived.
    notify.info('Booting Dagster+ preview…');
    try {
      const state = await previewApi.bootRemote(projectId, d.deployment_name, d.location_name);
      const bits = [`Preview ready — opening ${state.bd_name.slice(0, 12)}… (${state.drafts_applied.length} draft${state.drafts_applied.length === 1 ? '' : 's'} applied)`];
      _addInstallerToastLines(state.installer_actions, bits);
      notify.success(bits.join(' · '));
      window.open(state.webserver_url, '_blank');
      refreshRemotePreviews();
    } catch (e: any) {
      notify.error(`Remote preview failed: ${e?.response?.data?.detail || e?.message || String(e)}`);
    } finally {
      setBootingRemoteKey(null);
    }
  };

  const handleSyncRemote = async (d: Draft) => {
    if (!d.deployment_name) return;
    const key = `${d.deployment_name}::${d.location_name}`;
    setSyncingKey(key);
    try {
      const state = await previewApi.syncRemote(projectId, d.deployment_name, d.location_name);
      const bits = [`Synced ${state.drafts_applied.length} draft${state.drafts_applied.length === 1 ? '' : 's'} to ${state.bd_name.slice(0, 12)}…`];
      _addInstallerToastLines(state.installer_actions, bits);
      notify.success(bits.join(' · '));
      refreshRemotePreviews();
    } catch (e: any) {
      notify.error(`Sync failed: ${e?.response?.data?.detail || e?.message || String(e)}`);
    } finally {
      setSyncingKey(null);
    }
  };

  const handleStopRemote = async (baseDep: string, loc: string) => {
    const key = `${baseDep}::${loc}`;
    setStoppingKey(key);
    try {
      await previewApi.teardownRemote(projectId, baseDep, loc);
      notify.success('Preview stopped.');
      refreshRemotePreviews();
    } catch (e: any) {
      notify.error(`Stop failed: ${e?.response?.data?.detail || e?.message || String(e)}`);
    } finally {
      setStoppingKey(null);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
        <Dialog.Content className="fixed right-0 top-0 z-50 h-full w-[520px] max-w-[95vw] bg-white shadow-2xl border-l border-gray-200 flex flex-col">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <Layers className="w-4 h-4" /> Drafts
            </Dialog.Title>
            <div className="flex items-center gap-1">
              <button
                onClick={refreshPrStatuses}
                disabled={refreshingPr || drafts.filter((d) => d.status === 'promoted').length === 0}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 border border-gray-200 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Refresh PR live state (open / closed / merged) from GitHub"
              >
                {refreshingPr ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>PRs</span>
              </button>
              <button
                onClick={() => setSettingsOpen(true)}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 border border-gray-200"
                title="GitHub integration — PAT + repo mappings for local preview + promote"
              >
                <Settings className="w-3.5 h-3.5" />
                <span>GitHub</span>
              </button>
              <Dialog.Close className="rounded p-1 text-gray-500 hover:bg-gray-100">
                <X className="w-4 h-4" />
              </Dialog.Close>
            </div>
          </div>
          <Dialog.Description className="px-5 py-2 text-xs text-gray-500 border-b border-gray-100">
            What you have added but isn't live yet. Each one goes live when its pull request is merged.
          </Dialog.Description>
          {remotePreviews.length > 0 && (
            <div className="px-4 py-2 border-b border-gray-100 bg-sky-50/60">
              <div className="flex items-center gap-1.5 mb-1.5">
                <Radio className="w-3 h-3 text-sky-700 animate-pulse" />
                <span className="text-[11px] font-semibold uppercase tracking-wider text-sky-800">
                  Active preview{remotePreviews.length === 1 ? '' : 's'} ({remotePreviews.length})
                </span>
              </div>
              <ul className="space-y-1">
                {remotePreviews.map((p) => {
                  const key = `${p.base_deployment}::${p.location_name}`;
                  const stopping = stoppingKey === key;
                  return (
                    <li key={key} className="flex items-center gap-1.5 text-[11px]">
                      <a
                        href={p.webserver_url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex-1 min-w-0 truncate text-sky-900 hover:underline"
                        title={`${p.base_deployment} / ${p.location_name}`}
                      >
                        <span className="font-medium">{p.base_deployment.slice(0, 12)}…</span>
                        <span className="text-sky-700"> / {p.location_name}</span>
                        {' '}
                        <span className="text-sky-600">({p.draft_count} draft{p.draft_count === 1 ? '' : 's'})</span>
                        {p.fresh_bd_created === false && (
                          <span className="ml-1 text-[10px] px-1 py-0 rounded bg-white border border-sky-300 text-sky-800">
                            attached
                          </span>
                        )}
                      </a>
                      <button
                        onClick={() => handleStopRemote(p.base_deployment, p.location_name)}
                        disabled={stopping}
                        className="p-0.5 rounded hover:bg-sky-100 text-sky-800 disabled:opacity-50"
                        title={p.fresh_bd_created ? 'Stop preview (deletes the BD Designer created)' : 'Detach preview (leaves BD state on the target BD)'}
                      >
                        {stopping ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <div className="flex-1 overflow-auto">
            {loading ? (
              <div className="p-6 flex items-center gap-2 text-sm text-gray-500">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading drafts…
              </div>
            ) : error ? (
              <div className="p-6 text-sm text-red-700">{error}</div>
            ) : drafts.length === 0 ? (
              <div className="p-6 text-sm text-gray-500">
                <FileEdit className="w-6 h-6 mb-2 opacity-40" />
                Nothing waiting. Use <span className="font-medium">+ Add</span> at the top to add something.
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {drafts.map((d) => {
                  const expanded = expandedId === d.id;
                  // Dagster+ can only preview a location's own editable components. A library one is tried on its pull request.
                  const fromLibrary = !!d.edit || d.component_type.startsWith('dagster_community_components.');
                  const kind = plainName(d.component_type);
                  const title = d.title || /^\s*(?:asset_name|asset_key|name):\s*["']?([^"'\n]+)/m.exec(d.attributes)?.[1].trim() || kind;
                  const locLabel = d.location_name === SANDBOX_LOCATION_NAME ? 'Sandbox' : d.location_name;
                  return (
                    <li key={d.id} className="px-4 py-3 hover:bg-gray-50">
                      <div className="space-y-2">
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-gray-900 truncate">{title}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-gray-600">
                            <span title={d.component_type}>{d.edit ? (d.component_type === 'RunFix' ? 'Fix for a failed run' : d.edit.files?.some((f) => f.after === null) || /^Remove /.test(d.title ?? '') ? 'Removal' : d.component_type.split('.').pop() === 'AgenticPipelineComponent' ? 'Change to an agent' : 'Change') : d.component_type.endsWith('.EnhancedDataQualityChecks') ? 'New checks' : d.pieces?.length ? (d.pieces.length > 1 ? `${d.pieces.length} parts` : 'Pipeline') : title === kind ? 'New' : kind}, in {locLabel}</span>
                            {d.status === 'promoted' && d.promoted_pr_url && (() => {
                              const st = prStatuses[d.id]?.state;
                              if (!st || st === 'open') return null; // its button is below
                              const label = st === 'merged' ? 'Merged'
                                : st === 'closed' ? 'Pull request closed'
                                : st === 'deleted' ? 'Pull request deleted'
                                : 'Pull request';
                              const tone = st === 'merged' ? 'text-emerald-700'
                                : st === 'closed' || st === 'deleted' ? 'text-red-700'
                                : 'text-emerald-700';
                              return (
                                <a
                                  href={d.promoted_pr_url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className={`inline-flex items-center gap-0.5 hover:underline ${tone}`}
                                  title={prStatuses[d.id]?.message}
                                >
                                  {label} <ExternalLink className="w-3 h-3" />
                                </a>
                              );
                            })()}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {!fromLibrary && (() => {
                            const preview = previewForDraft(d.deployment_name, d.location_name);
                            const key = `${d.deployment_name}::${d.location_name}`;
                            const booting = bootingKey === key;
                            if (preview?.status === 'ready' && preview.webserver_url) {
                              return (
                                <a
                                  href={preview.webserver_url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100"
                                  title={`Laptop preview running on port ${preview.port}`}
                                >
                                  Local ↗
                                </a>
                              );
                            }
                            const inFlight = booting || (preview && !['ready','error','idle'].includes(preview.status));
                            return (
                              <button
                                onClick={() => handlePreview(d)}
                                disabled={!!inFlight || !d.deployment_name}
                                className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-60 disabled:cursor-not-allowed"
                                title="Try it on this computer, with a copy of the project's code"
                              >
                                {inFlight ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Play className="w-3 h-3" />
                                )}
                                {inFlight ? (preview?.status ?? '…') : 'Try on this computer'}
                              </button>
                            );
                          })()}
                          {!fromLibrary && (() => {
                            const key = `${d.deployment_name}::${d.location_name}`;
                            const booting = bootingRemoteKey === key;
                            const syncing = syncingKey === key;
                            const remote = remotePreviewForDraft(d.deployment_name, d.location_name);
                            // Once a preview is live, show a green "Open" link
                            // + explicit Sync button (Astronomer-style — no more
                            // implicit re-apply on every button click).
                            if (remote) {
                              return (
                                <>
                                  <a
                                    href={remote.webserver_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100"
                                    title={`Cloud preview running (${remote.bd_name.slice(0, 12)}…)`}
                                  >
                                    <Cloud className="w-3 h-3" /> Open ↗
                                  </a>
                                  <button
                                    onClick={() => handleSyncRemote(d)}
                                    disabled={syncing}
                                    className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-60 disabled:cursor-not-allowed"
                                    title="Re-apply the current draft set to the running preview"
                                  >
                                    {syncing ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                                    {syncing ? 'Syncing…' : 'Sync'}
                                  </button>
                                </>
                              );
                            }
                            return (
                              <button
                                onClick={() => handleRemotePreview(d)}
                                disabled={booting || !d.deployment_name}
                                className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-60 disabled:cursor-not-allowed"
                                title="Try it on Dagster+, in a copy of the project"
                              >
                                {booting ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Cloud className="w-3 h-3" />
                                )}
                                {booting ? 'Starting…' : 'Try on Dagster+'}
                              </button>
                            );
                          })()}
                          {(() => {
                            const promoted = d.status === 'promoted' && d.promoted_pr_url;
                            const st = promoted ? prStatuses[d.id]?.state : undefined;
                            // Open PR: link out. Merged: link out with green
                            // check tone. Closed / deleted: nudge user to
                            // re-promote (opens a fresh PR against the same
                            // target with a fresh branch name).
                            if (promoted && st === 'open') {
                              return (
                                <a
                                  href={d.promoted_pr_url!}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100"
                                  title={prStatuses[d.id]?.message}
                                >
                                  See pull request <ExternalLink className="w-3 h-3" />
                                </a>
                              );
                            }
                            if (promoted && st === 'merged') {
                              return (
                                <a
                                  href={d.promoted_pr_url!}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-700"
                                  title={prStatuses[d.id]?.message}
                                >
                                  Merged <ExternalLink className="w-3 h-3" />
                                </a>
                              );
                            }
                            if (promoted && (st === 'closed' || st === 'deleted')) {
                              return (
                                <button
                                  onClick={() => handlePromote(d.id)}
                                  disabled={promotingId === d.id}
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-60 disabled:cursor-not-allowed"
                                  title={`${prStatuses[d.id]?.message ?? ''} Click to open a fresh PR.`}
                                >
                                  {promotingId === d.id ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <GitPullRequest className="w-3 h-3" />
                                  )}
                                  {promotingId === d.id ? 'Opening…' : 'Open a new one'}
                                </button>
                              );
                            }
                            if (promoted) {
                              // Promoted locally but no live state yet — the
                              // status poll hasn't returned. Fall back to
                              // the old link so we're never worse than before.
                              return (
                                <a
                                  href={d.promoted_pr_url!}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100"
                                >
                                  See pull request <ExternalLink className="w-3 h-3" />
                                </a>
                              );
                            }
                            return (
                              <button
                                onClick={() => handlePromote(d.id)}
                                disabled={promotingId === d.id}
                                className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed"
                                title="Suggest this change on GitHub, with a copy on Dagster+ to try it in"
                              >
                                {promotingId === d.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <GitPullRequest className="w-3 h-3" />
                                )}
                                {promotingId === d.id ? 'Opening…' : 'Open pull request'}
                              </button>
                            );
                          })()}
                          <button
                            onClick={() => setExpandedId(expanded ? null : d.id)}
                            className="text-[11px] px-2 py-1 rounded hover:bg-gray-200 text-gray-600"
                          >
                            {d.edit ? (expanded ? 'Hide the change' : 'See the change') : expanded ? 'Hide settings' : 'See settings'}
                          </button>
                          <button
                            onClick={() => handleDelete(d.id)}
                            className="text-[11px] p-1 rounded hover:bg-red-50 text-red-600"
                            title="Delete draft"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      {d.status === 'promoted' && d.promoted_pr_url && prStatuses[d.id]?.state !== 'closed' && prStatuses[d.id]?.state !== 'deleted' && (
                        <BranchCopy projectId={projectId} draftId={d.id} pullRequest={d.promoted_pr_url} agent={!!d.edit && d.component_type === 'AgenticPipelineComponent'} />
                      )}
                      {expanded && (
                        <pre className="mt-2 max-h-72 overflow-auto bg-gray-50 border border-gray-200 rounded p-2 text-[11px] leading-snug font-mono whitespace-pre-wrap">
                          {d.attributes}
                        </pre>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
      <PromotionSettingsModal open={settingsOpen} onOpenChange={setSettingsOpen} />
      <PromoteTargetDialog
        open={!!targetAsk}
        onOpenChange={(o) => { if (!o) setTargetAsk(null); }}
        org={targetAsk?.org ?? ''}
        location={targetAsk?.location ?? ''}
        hasToken={targetAsk?.hasToken ?? false}
        suggestedRepo={targetAsk?.suggestedRepo}
        onSaved={() => {
          const ask = targetAsk;
          setTargetAsk(null);
          if (!ask) return;
          if (ask.then === 'promote') handlePromote(ask.draftId);
          else { const d = drafts.find((x) => x.id === ask.draftId); if (d) handlePreview(d); }
        }}
        onOpenFullSettings={() => setSettingsOpen(true)}
        purpose={targetAsk?.then ?? 'promote'}
      />
    </Dialog.Root>
  );
}
