/**
 * POST /templates/install-via-cli/<id>, with one extra behavior every caller needs: if the project's
 * dagster-community-components is deliberately pinned to a version that predates the component (the backend answers
 * 409 `component_requires_package_upgrade`), ask the user whether to upgrade the package and, if they agree, retry with
 * `upgrade_package: true`. If they decline, the caller gets a 409 Response whose `detail` is a plain message string
 * (so its existing `throw new Error(body.detail)` shows something readable), and nothing was written.
 *
 * Drop-in for `fetch(`${API_BASE}/templates/install-via-cli/${id}`, init)`: same Response back.
 */
import { API_BASE } from '../services/api';
import { confirmDialog, notify } from '../components/Notifications';
import { confirmUpgradeBeforeAdd, type LibraryVersionStatus } from './libraryVersion';

const UPGRADE_CODE = 'component_requires_package_upgrade';

export interface InstallViaCliOptions {
  /** The project's library version status: when it says the installed library lacks this component, ask first (and
   *  send `upgrade_package: true` if the user agrees) instead of finding out from the backend. */
  versionStatus?: LibraryVersionStatus | null;
  componentName?: string;
}

function notAdded(message: string): Response {
  return new Response(JSON.stringify({ detail: message }), { status: 409, headers: { 'Content-Type': 'application/json' } });
}

export async function installViaCli(componentId: string, init: RequestInit, opts: InstallViaCliOptions = {}): Promise<Response> {
  const url = `${API_BASE}/templates/install-via-cli/${componentId}`;
  if (opts.versionStatus) {
    const extra = await confirmUpgradeBeforeAdd(
      opts.versionStatus, componentId, opts.componentName || componentId, confirmDialog, (m) => notify.info(m),
    );
    if (extra === null) return notAdded('Not added: this component needs a newer version of the component library.');
    if (Object.keys(extra).length) {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(String(init.body ?? '{}')); } catch { /* keep {} */ }
      init = { ...init, body: JSON.stringify({ ...payload, ...extra }) };
    }
  }
  const res = await fetch(url, init);
  if (res.status !== 409) return res;

  const body = await res.clone().json().catch(() => null as any);
  const detail = body?.detail;
  if (!detail || typeof detail !== 'object' || detail.code !== UPGRADE_CODE) return res;

  const message: string = detail.message || 'This component needs a newer dagster-community-components.';
  const upgrade = await confirmDialog(
    `${message}\n\nUpgrade dagster-community-components in this project now? Other components keep working; the package is upgraded to the latest release.`,
    { title: 'Upgrade required' },
  );
  if (!upgrade) return notAdded(message);

  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(String(init.body ?? '{}')); } catch { /* keep {} */ }
  return fetch(url, { ...init, body: JSON.stringify({ ...payload, upgrade_package: true }) });
}
