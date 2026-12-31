import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { agentToolsApi, connectionsApi, envVarsApi, type KeyToBring } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { useDagsterPlusSession } from './DagsterPlusSignIn';

type Place = { deployment: string; key: KeyToBring };
/** Asked once for all fields. One that failed isn't asked again by every field that opens. */
const ONCE = { staleTime: 5 * 60_000, retry: false, retryOnMount: false, refetchOnWindowFocus: false } as const;

/** What the deployments have, while `ask`. Empty until all have answered, so that nothing changes under the mouse. */
export function usePlusKeys(projectId: string, ask: boolean): Place[] {
  const live = useProjectStore((s) => s.currentProject?.id === projectId && !!s.currentProject.is_dagster_plus);
  const { session } = useDagsterPlusSession();
  const on = ask && !!projectId && !live && !!session?.signed_in;
  const org = session?.organization;
  const { data: there } = useQuery({ queryKey: ['plus-deployments', projectId, org], queryFn: () => agentToolsApi.deployments(projectId), enabled: on, ...ONCE });
  const deployments = there?.deployments ?? [];
  const lists = useQueries({ queries: deployments.map((d) => ({ queryKey: ['keys-on-plus', projectId, org, d], queryFn: () => envVarsApi.toBring(projectId, d), enabled: on, ...ONCE })) });
  if (!on || lists.some((l) => l.isLoading)) return [];
  return deployments.flatMap((deployment, i) => (lists[i].data ?? []).filter((k) => k.can_view).map((key) => ({ deployment, key })));
}

/** Which deployments have a key that isn't here yet: the first of these names that any has. */
function usePlaces(projectId: string, names: string[]): Place[] {
  const { data: saved } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const all = usePlusKeys(projectId, !!saved && names.length > 0 && !saved.keys.some((k) => names.includes(k.name) && k.filled_in));
  const found = names.find((name) => all.some((p) => p.key.name === name));
  return found ? all.filter((p) => p.key.name === found) : [];
}

/** Under a field whose key isn't in this project yet: copies it from a Dagster+ deployment that has it. Shows nothing otherwise. */
export function KeyFromPlus({ projectId, names, sayName = false, onCopied }: {
  projectId: string;
  /** What the key may be called, likeliest first. */
  names: string[];
  /** Where the field doesn't show the name already. */
  sayName?: boolean;
  onCopied?: (name: string) => void;
}) {
  const places = usePlaces(projectId, names);
  return places.length ? <Offer key={places[0].key.name} projectId={projectId} places={places} sayName={sayName} onCopied={onCopied} /> : null;
}

function Offer({ projectId, places, sayName, onCopied }: { projectId: string; places: Place[]; sayName: boolean; onCopied?: (name: string) => void }) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState(() => localStorage.getItem('dd-keys-from'));
  const { deployment, key } = places.find((p) => p.deployment === picked) ?? places[0];
  // The form may have changed while it was copied.
  const latest = useRef(onCopied);
  latest.current = onCopied;
  const open = useRef(false);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const copy = useMutation({
    mutationFn: async () => {
      const copied = await envVarsApi.bring(projectId, deployment, [key.name], true);
      if (copied.includes(key.name)) return;
      // Somebody filled it in meanwhile, or took it off Dagster+.
      const { keys } = await connectionsApi.keys(projectId);
      if (!keys.some((k) => k.name === key.name && k.filled_in)) throw new Error(`${deployment} doesn’t have it any more.`);
    },
    onSuccess: () => {
      queryClient.setQueryData<{ keys: { name: string; filled_in: boolean }[] }>(['saved-keys', projectId], (old) => old && { ...old, keys: [...old.keys.filter((k) => k.name !== key.name), { name: key.name, filled_in: true }] });
      if (open.current) latest.current?.(key.name);
      void queryClient.invalidateQueries({ queryKey: ['saved-keys', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['ingestion-wizard-env-vars', projectId] });
    },
  });
  return (
    <div className="mt-1 text-xs font-normal text-gray-500">
      {sayName ? <><span className="break-all font-mono text-gray-700">{key.name}</span> is on Dagster+</> : 'On Dagster+'}{' '}
      {places.length > 1 ? (
        <select aria-label="Deployment to copy it from" value={deployment} disabled={copy.isPending} onChange={(e) => { setPicked(e.target.value); localStorage.setItem('dd-keys-from', e.target.value); }} className="rounded border border-gray-300 px-1 py-0.5 text-xs">
          {places.map((p) => <option key={p.deployment}>{p.deployment}</option>)}
        </select>
      ) : `(${deployment})`}{' '}
      <button type="button" onClick={() => copy.mutate()} disabled={copy.isPending} className="font-medium text-primary hover:underline disabled:opacity-50">{copy.isPending ? 'Copying…' : 'Copy it here'}</button>
      <span className="block">It’s the real one: what you run here with it uses the same accounts and databases.{!key.for_local && ' It isn’t marked for local use there.'}</span>
      {copy.error && <span role="alert" className="block text-red-700">{(copy.error as any).response?.data?.detail || copy.error.message}</span>}
    </div>
  );
}
