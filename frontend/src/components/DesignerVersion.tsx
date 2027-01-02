import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpCircle, X } from 'lucide-react';
import { API_BASE } from '../services/api';
import { isTauri } from '../services/tauri';
import { notify } from './Notifications';

interface DesignerVersion { version: string | null; latest: string | null; update: boolean }

export function useDesignerVersion() {
  return useQuery({
    queryKey: ['designer-version'],
    queryFn: async (): Promise<DesignerVersion | null> => {
      const res = await fetch(`${API_BASE}/designer-version`);
      return res.ok ? res.json() : null;
    },
    staleTime: 60 * 60 * 1000,
    refetchInterval: 60 * 60 * 1000,
    retry: false,
  }).data;
}

/** a comes after b: 0.1.140 after 0.1.99. */
export function isNewerVersion(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const [x, y] = [a, b].map((v) => (v.match(/\d+/g) ?? []).map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** The app's own update window: what's new, and the choice to do it now. */
async function update() {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('check_for_updates');
  } catch (e) {
    notify.error(`Couldn't look for updates: ${e instanceof Error ? e.message : e}`);
  }
}

/** Next to the version number: there is a newer Designer. */
export function DesignerUpdateButton({ iconOnly }: { iconOnly?: boolean }) {
  const now = useDesignerVersion();
  if (!now?.update || !isTauri) return null;
  return (
    <button
      onClick={update}
      title={`Designer ${now.latest} is out. You have ${now.version}.`}
      aria-label="Update Designer"
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium bg-amber-100 text-amber-800 hover:bg-amber-200"
    >
      <ArrowUpCircle className="w-3 h-3" />
      {!iconOnly && 'Update'}
    </button>
  );
}

/** A newer Designer saved this project: nothing is lost, but this one may not show all of it. */
export function NewerDesignerNotice({ projectId, savedWith }: { projectId: string; savedWith?: string | null }) {
  const now = useDesignerVersion();
  const [closed, setClosed] = useState<string | null>(null);
  if (!now?.version || !isNewerVersion(savedWith, now.version) || closed === projectId) return null;
  return (
    <div role="status" className="flex items-center gap-3 border-b border-amber-200 bg-amber-50 px-5 py-2 text-sm text-amber-900">
      <span className="flex-1">
        This project was last saved with Designer {savedWith}, and you have {now.version}. Everything in it is kept, but some things may not show here.
      </span>
      {isTauri && <button onClick={update} className="flex-shrink-0 rounded bg-amber-100 px-2 py-1 text-xs font-medium hover:bg-amber-200">Update Designer</button>}
      <button onClick={() => setClosed(projectId)} aria-label="Close" className="flex-shrink-0 text-amber-700 hover:text-amber-900"><X className="w-4 h-4" /></button>
    </div>
  );
}
