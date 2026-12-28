import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { agentToolsApi, type ToolServer } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import type { Project } from '@/types';
import { DagsterPlusSignIn, useDagsterPlusSession } from './DagsterPlusSignIn';
import { notify } from './Notifications';
import { SignIn } from './SignIn';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;

/** Gives a project on Dagster+ its own sign-in to a service, kept and renewed there. */
export function UseOnDagsterPlus({ project, server, onClose }: { project: Project; server: ToolServer; onClose: () => void }) {
  const { session } = useDagsterPlusSession();
  const { data, error, refetch } = useQuery({
    queryKey: ['deployments', project.id, session?.organization],
    queryFn: () => agentToolsApi.deployments(project.id),
    enabled: !!session,
    retry: false,
  });
  const [picked, setPicked] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const deployment = picked ?? data?.chosen ?? '';
  const service = server.service === 'MCP server' ? server.name : server.service;

  const save = async () => {
    if (!signedIn) return;
    setSaving(true);
    setProblem(null);
    try {
      const done = await agentToolsApi.useOnDagsterPlus(project.id, server.step, signedIn, deployment);
      await useProjectStore.getState().loadProject(project.id);
      notify.success(`${service} is signed in on ${done.deployment}. Publish the project to start using it. The sign-in is renewed ${done.renewed}.`);
      onClose();
    } catch (e) {
      setProblem(`${words(e, 'It could not be saved.')} Sign in again to retry.`);
      setSignedIn(null);
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onKeyDown={(e) => { if (e.key === 'Escape' && !saving) { e.stopPropagation(); onClose(); } }}>
      <div role="dialog" aria-modal="true" aria-label={`Use ${service} on Dagster+`} className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">Use {service} on Dagster+</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm text-gray-700">
          <p>Dagster+ needs its own sign-in. You sign in once more, and a small scheduled job on Dagster+ keeps it working.</p>
          <p className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
            The sign-in is stored in your Dagster+ deployment and can see whatever you can see in {service}. People who can change code there could use it.
          </p>
          {!session ? <Loader2 className="h-4 w-4 animate-spin text-gray-400" /> : error ? (
            <p role="alert" className="text-red-700">{words(error, 'Dagster+ could not be reached.')} <button type="button" onClick={() => refetch()} className="underline">Try again</button></p>
          ) : !data ? <p role="status" className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking up your deployments</p>
            : !data.organization ? <DagsterPlusSignIn compact /> : (
              <>
                <label className="block">
                  <span className="mb-1 block font-medium text-gray-900">Deployment in {data.organization}</span>
                  <select value={deployment} onChange={(e) => setPicked(e.target.value)} disabled={saving} className="w-full rounded-md border border-gray-300 px-3 py-2">
                    {data.deployments.map((d) => <option key={d}>{d}</option>)}
                  </select>
                </label>
                <div>
                  <span className="mb-1 block font-medium text-gray-900">{service}</span>
                  <SignIn projectId={project.id} form={server.sign_in!.form} url={server.sign_in!.url ?? undefined} before={false} forDagsterPlus google={{ step: server.step }} onChange={setSignedIn} />
                </div>
              </>
            )}
          {problem && <p role="alert" className="flex items-start gap-1.5 text-red-700"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{problem}</span></p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3">
          <button type="button" onClick={onClose} disabled={saving} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">Cancel</button>
          <button type="button" onClick={save} disabled={!signedIn || !deployment || saving} className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />} Save to Dagster+
          </button>
        </div>
      </div>
    </div>
  );
}
