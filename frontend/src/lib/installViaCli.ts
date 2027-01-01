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
  /** For a caller that opens the step's form next: don't wait for the packages it needs. They are installed meanwhile, and
   *  saving waits for them (`packagesReady`). */
  openFirst?: boolean;
}

const installing = new Map<string, Promise<void>>();

/** Resolves when what the open form's step needs has been installed. Nothing going on: at once. */
export const packagesReady = (projectId: string): Promise<void> => installing.get(projectId) ?? Promise.resolve();
export const packagesPending = (projectId: string): boolean => installing.has(projectId);

function installPackages(projectId: string, url: string, init: RequestInit, name: string): void {
  const work = (async () => {
    try {
      const res = await fetch(url, init);
      const body = await res.json().catch(() => null as any);
      const failed = res.ok ? body?.dependencies?.failed : body?.detail ?? `HTTP ${res.status}`;
      if (failed) notify.problem(typeof failed === 'string' ? failed : failed.message, { title: `Some of what ${name} needs could not be installed`, kind: 'warning' });
    } catch (error) {
      notify.problem(error, { title: `Some of what ${name} needs could not be installed`, kind: 'warning' });
    }
  })();
  const both = Promise.all([installing.get(projectId), work]).then(() => { if (installing.get(projectId) === both) installing.delete(projectId); });
  installing.set(projectId, both);
}

const NOT_ADDED = 'Not added: ';

/** Says why a step wasn't added, unless the person already heard it or said no to the upgrade themselves. */
export function sayNotAdded(e: Error) {
  if (!e.message.startsWith(NOT_ADDED)) notify.error(`Could not add it: ${e.message}`);
}

function notAdded(message: string): Response {
  return new Response(JSON.stringify({ detail: NOT_ADDED + message }), { status: 409, headers: { 'Content-Type': 'application/json' } });
}

export async function installViaCli(componentId: string, init: RequestInit, opts: InstallViaCliOptions = {}): Promise<Response> {
  if (!opts.openFirst) return install(componentId, init, opts);
  const payload = JSON.parse(String(init.body ?? '{}'));
  const res = await install(componentId, { ...init, body: JSON.stringify({ ...payload, packages_later: true }) }, opts);
  const body = res.ok ? await res.clone().json().catch(() => null as any) : null;
  if (body?.packages_pending) installPackages(payload.project_id, `${API_BASE}/templates/install-via-cli/${componentId}`, init, opts.componentName || 'this step');
  return res;
}

async function install(componentId: string, init: RequestInit, opts: InstallViaCliOptions): Promise<Response> {
  const url = `${API_BASE}/templates/install-via-cli/${componentId}`;
  if (opts.versionStatus) {
    const extra = await confirmUpgradeBeforeAdd(
      opts.versionStatus, componentId, opts.componentName || componentId, confirmDialog, (m) => notify.info(m),
    );
    if (extra === null) return notAdded('this component needs a newer version of the component library.');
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

export interface BatchInstallItem {
  component_id: string;
  instance_name: string;
  attributes: Record<string, any>;
  /** The library version that has these settings, when older ones don't. */
  needs_version?: string;
  /** What it makes, where its settings don't say so in a way every step shares. */
  makes?: string[];
}

export interface BatchInstallResult {
  component_id: string;
  instance_name: string | null;
  ok: boolean;
  component_type?: string;
  defs_yaml?: string;
  dropped_attributes?: string[];
  warning?: string | null;
  error?: string;
}

export interface BatchInstallResponse {
  ok: boolean;
  /** true/false when the single definitions load settled it, null when it couldn't (timeout, no environment). */
  valid: boolean | null;
  rolled_back: boolean;
  error: string | null;
  validation_error: string | null;
  failing_components: string[];
  /** The refreshed project (graph included) when the load succeeded. */
  project: any | null;
  results: BatchInstallResult[];
  dependencies?: { installed?: string[]; failed?: string | null } | null;
  missing_system_deps?: string[];
  warnings: string[];
  timings?: Record<string, number>;
}

/**
 * POST /templates/install-batch: add several component instances, then validate and refresh the project with ONE
 * definitions load. Same pinned-library handling as installViaCli: on a 409 `component_requires_package_upgrade`, ask
 * and retry with `upgrade_package: true`. Throws with a readable message on any other HTTP error.
 */
export async function installBatch(
  projectId: string,
  items: BatchInstallItem[],
  onProgress?: (message: string) => void,
): Promise<BatchInstallResponse> {
  const stop = onProgress ? watchInstallProgress(projectId, onProgress) : undefined;
  try {
    return await sendInstallBatch(projectId, items);
  } finally {
    stop?.();
  }
}

/** Poll what the running install is doing ("Installing prerequisites: polars…"). Returns a stop function. */
function watchInstallProgress(projectId: string, onProgress: (message: string) => void): () => void {
  let stopped = false;
  let last = '';
  const tick = async () => {
    try {
      const res = await fetch(`${API_BASE}/templates/install-progress/${projectId}`);
      const message = res.ok ? (await res.json())?.message : null;
      if (!stopped && message && message !== last) onProgress((last = message));
    } catch {
      /* progress is a nicety; the install itself reports errors */
    }
  };
  const timer = setInterval(tick, 1000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function sendInstallBatch(projectId: string, items: BatchInstallItem[]): Promise<BatchInstallResponse> {
  const url = `${API_BASE}/templates/install-batch`;
  const send = (extra: Record<string, unknown> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: projectId, items, ...extra }),
    });
  let res = await send();
  if (res.status === 409) {
    const body = await res.clone().json().catch(() => null as any);
    const detail = body?.detail;
    if (detail && typeof detail === 'object' && detail.code === UPGRADE_CODE) {
      const message: string = detail.message || 'A component needs a newer dagster-community-components.';
      const upgrade = await confirmDialog(
        `${message}\n\nUpgrade dagster-community-components in this project now? Other components keep working; the package is upgraded to the latest release.`,
        { title: 'Upgrade required' },
      );
      if (!upgrade) throw new Error(message);
      res = await send({ upgrade_package: true });
    }
  }
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok) {
    const detail = body?.detail;
    throw new Error(typeof detail === 'string' ? detail : detail?.message || `HTTP ${res.status}`);
  }
  return body as BatchInstallResponse;
}
