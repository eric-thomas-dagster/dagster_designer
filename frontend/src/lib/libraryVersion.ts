/**
 * Version awareness for Eric's component library (the `dagster-community-components` package): which version the
 * project has installed, the latest release, which catalog components need a newer version than the project has, and
 * what each newer release added or changed. Backed by GET /templates/library-version/<project>; every field is
 * best-effort (offline -> nothing to show, never an error).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_BASE } from '../services/api';

export interface LibraryRelease {
  version: string;
  from_version: string;
  date: string;
  /** True when this entry stands for several older releases rolled into one diff. */
  combined: boolean;
  release_count: number;
  added: string[];
  changed: string[];
}

export interface LibraryVersionStatus {
  package: string;
  installed: string | null;
  latest: string | null;
  upgrade_available: boolean;
  /** Catalog component ids the installed package doesn't ship. */
  needs_upgrade: string[];
  /** Of those, the ones no release has yet (null = unknown). */
  unreleased: string[] | null;
  /** component id -> first release that has it (only for components newer than the installed version). */
  added_in: Record<string, string>;
  releases: LibraryRelease[];
  releases_complete: boolean;
  offline: boolean;
  pin: string | null;
}

export const libraryVersionKey = (projectId?: string) => ['library-version', projectId];

export function useLibraryVersion(projectId?: string) {
  return useQuery({
    queryKey: libraryVersionKey(projectId),
    queryFn: async (): Promise<LibraryVersionStatus | null> => {
      const res = await fetch(`${API_BASE}/templates/library-version/${projectId}?releases=true`);
      if (!res.ok) return null;
      return res.json();
    },
    enabled: !!projectId,
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
}

export interface ComponentVersionNote {
  kind: 'upgrade' | 'unreleased';
  /** Short badge text. */
  label: string;
  /** One or two sentences for a tooltip or the detail view. */
  explanation: string;
}

/** Why a catalog component can't be used with the project's installed library version, or null if it can. */
export function componentVersionNote(status: LibraryVersionStatus | null | undefined, componentId: string): ComponentVersionNote | null {
  if (!status || !status.needs_upgrade.includes(componentId)) return null;
  const have = status.installed ? `v${status.installed}` : 'the installed version';
  if (status.unreleased?.includes(componentId)) {
    return {
      kind: 'unreleased',
      label: 'Next release',
      explanation:
        `This component is in the library's catalog but not in a published release yet` +
        (status.latest ? ` (latest is v${status.latest})` : '') +
        `. It becomes available once the next version is released.`,
    };
  }
  const since = status.added_in[componentId];
  return {
    kind: 'upgrade',
    label: since ? `Needs v${since}` : 'Needs upgrade',
    explanation:
      `This project has ${status.package} ${have}, which doesn't include this component` +
      (since ? ` (it was added in v${since})` : '') +
      `. Adding it upgrades the library` +
      (status.latest ? ` to v${status.latest}` : '') +
      `; your other components keep working.`,
  };
}

/**
 * Before adding a component the installed library lacks: explain and ask. Returns the extra request fields to send
 * (`{ upgrade_package: true }` when the user agreed, `{}` when no upgrade is needed), or null when the add should not
 * go ahead (the user declined, or the component isn't released yet).
 */
export async function confirmUpgradeBeforeAdd(
  status: LibraryVersionStatus | null | undefined,
  componentId: string,
  componentName: string,
  confirm: (message: string, opts: { title: string }) => Promise<boolean>,
  notifyInfo: (message: string) => void,
): Promise<Record<string, unknown> | null> {
  const note = componentVersionNote(status, componentId);
  if (!note) return {};
  if (note.kind === 'unreleased') {
    notifyInfo(`${componentName}: ${note.explanation}`);
    return null;
  }
  const ok = await confirm(`${componentName}: ${note.explanation}\n\nUpgrade the library and add it now?`, {
    title: 'Library upgrade needed',
  });
  return ok ? { upgrade_package: true } : null;
}

/** Upgrade the project's library to the latest release, then refresh everything that depends on the installed version. */
export function useUpgradeLibrary(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await fetch(`${API_BASE}/templates/library-version/${projectId}/upgrade`, { method: 'POST' });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) {
        // The old version is back when the project didn't load with the new one; what Dagster said goes under "Details".
        const { message, details } = typeof body.detail === 'object' ? body.detail : { message: body.detail, details: null };
        throw Object.assign(new Error(message || 'Upgrade failed'), { details, undone: res.status === 409 });
      }
      return body as { previous: string | null; installed: string | null; latest: string | null };
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: libraryVersionKey(projectId) });
      await queryClient.invalidateQueries({ queryKey: ['installed-components', projectId] });
    },
  });
}
