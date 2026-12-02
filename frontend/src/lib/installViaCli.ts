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
import { confirmDialog } from '../components/Notifications';

const UPGRADE_CODE = 'component_requires_package_upgrade';

export async function installViaCli(componentId: string, init: RequestInit): Promise<Response> {
  const url = `${API_BASE}/templates/install-via-cli/${componentId}`;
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
  if (!upgrade) {
    return new Response(JSON.stringify({ detail: message }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(String(init.body ?? '{}')); } catch { /* keep {} */ }
  return fetch(url, { ...init, body: JSON.stringify({ ...payload, upgrade_package: true }) });
}
