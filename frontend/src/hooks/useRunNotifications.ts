import { ASSETS_RAN_EVENT } from '@/lib/runResult';
import { useEffect, useRef } from 'react';
import { agentsApi, runsApi } from '@/services/api';
import { sendNativeNotification } from '@/services/tauri';
import { notify } from '@/components/Notifications';
import { getRunNotifications } from '@/lib/runNotificationsPref';
import { isRunning } from '@/lib/runningAssets';
import { justAnnounced } from '@/lib/runResult';
import { openMonitor, openRun } from '@/lib/runLink';
import { stepsOf } from '@/lib/agentFlow';
import { describeApproval, describeChecks, describeFinishedRun, detectFinishedRuns, firstToSay, worthAnAlert } from '@/lib/runTransitions';
import { useProjectStore } from './useProject';

const POLL_MS = 15000;
/** Dagster+ projects other than the one on screen are checked every this-many polls (about a minute). */
const BACKGROUND_EVERY = 4;

/**
 * Tells you when a run finishes, and when a check in it didn't pass (the run itself says it worked): an in-app toast always, and a
 * desktop notification (if the Preference is on, and the browser allows it).
 *
 * Watches the open project, plus every Dagster+ project even when it isn't the one on screen. Dagster+ runs happen on Dagster's
 * servers whether or not this window is showing, so with the tray enabled (see useBackgroundMode) the app keeps telling you about
 * them. Open-source projects only run while you're working in them, so only the open one is watched.
 *
 * Only runs that finish while we watch are announced, however short they are (see detectFinishedRuns).
 */
export function useRunNotifications() {
  const currentId = useProjectStore((s) => s.currentProject?.id);
  const projects = useProjectStore((s) => s.projects);
  const seen = useRef<Map<string, Map<string, string>>>(new Map());
  const since = useRef<Map<string, number>>(new Map());
  const latest = useRef({ currentId, projects });
  latest.current = { currentId, projects };

  useEffect(() => {
    let cancelled = false;
    let tick = 0;

    const watch = async (projectId: string, projectName: string | undefined, showName: boolean) => {
      if (!since.current.has(projectId)) since.current.set(projectId, Date.now());
      try {
        const { runs } = await runsApi.query(projectId, { limit: 25 });
        if (cancelled) return;
        let byRun = seen.current.get(projectId);
        if (!byRun) seen.current.set(projectId, (byRun = new Map()));
        for (const finished of detectFinishedRuns(byRun, runs, since.current.get(projectId))) {
          const checks = await runsApi.checksNotPassed(projectId, finished.runId).catch(() => []);
          if (cancelled) return;
          const alert = worthAnAlert(finished.status, checks, getRunNotifications());
          const found = describeChecks(checks, showName ? projectName : undefined);
          if (found) {
            const first = checks.find((c) => c.result !== 'error') ?? checks[0];
            const open = showName ? undefined : () => openMonitor(first.asset, first.check);
            notify.warning(`${found.title}. ${found.body.replace(/\n/g, ', ')}`, 10_000, open && { label: 'Open', onClick: open });
            if (alert) sendNativeNotification(found.title, found.body, { id: finished.runId, onClick: open });
            continue;
          }
          const run = runs.find((r) => r.run_id === finished.runId)!;
          const asks = !showName && useProjectStore.getState().currentProject?.components.some((c) => stepsOf(c.attributes ?? {}).some((s) => s.op === 'approve'));
          const asked = asks && finished.status === 'SUCCESS' ? (await agentsApi.approvals(projectId).catch(() => ({ approvals: [] }))).approvals : [];
          if (cancelled) return;
          const approval = describeApproval(run, asked);
          // What is on screen can show it now, whoever started the run: a schedule, or an agent that carried on after an answer.
          if (!showName && !approval?.quiet && finished.status === 'SUCCESS') window.dispatchEvent(new CustomEvent(ASSETS_RAN_EVENT, { detail: { assetKeys: run.assets ?? [] } }));
          if (approval?.quiet || (approval?.waits && !firstToSay(approval.agent!))) continue;
          if (approval) {
            const open = () => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: approval.waits ? 'home' : 'agents' }));
            const button = showName ? undefined : { label: approval.waits ? 'Answer' : 'Open', onClick: open };
            if (approval.waits) notify.info(`${approval.title}.`, { durationMs: 0, action: button }); else notify.success(`${approval.title}.`, { action: button });
            // Somebody is needed, so this one comes too when only problems are asked for.
            if (alert || (approval.waits && getRunNotifications() !== 'off')) sendNativeNotification(approval.title, projectName ?? '', { id: finished.runId, onClick: showName ? undefined : open });
            continue;
          }
          const { title, body } = describeFinishedRun(finished, showName ? projectName : undefined);
          const text = showName && projectName ? `${finished.label} (${projectName})` : finished.label;
          // A run started by a click here is announced there, with a button to its result.
          const made = runs.find((r) => r.run_id === finished.runId)?.assets ?? [];
          const own = !showName && (justAnnounced(made) || made.some((k) => isRunning(projectId, k)));
          if (finished.status === 'SUCCESS') { if (!own) notify.success(`${text} finished`); }
          else if (finished.status === 'FAILURE') { if (!own) notify.error(`${text} failed`); }
          else notify.warning(`${text} was canceled`);
          if (alert) sendNativeNotification(title, body, { id: finished.runId, onClick: showName ? undefined : () => openRun(finished.runId) });
        }
      } catch {
        // Background watcher: a failed poll just tries again next time.
      }
    };

    const poll = () => {
      const { currentId: open, projects: all } = latest.current;
      const everyone = tick % BACKGROUND_EVERY === 0;
      tick += 1;
      if (open) watch(open, all.find((p) => p.id === open)?.name, false);
      if (!everyone) return;
      for (const p of all) {
        if (p.id !== open && (p as any).is_dagster_plus) watch(p.id, p.name, true);
      }
    };

    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // A different project's history starts fresh: only what finishes from now on is announced.
  useEffect(() => {
    if (!currentId) return;
    seen.current.delete(currentId);
    since.current.set(currentId, Date.now());
  }, [currentId]);
}
