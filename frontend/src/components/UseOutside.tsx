import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Loader2, X } from 'lucide-react';
import { knowledgeApi } from '@/services/api';
import { openExternalUrl } from '@/services/tauri';
import { useProjectStore } from '@/hooks/useProject';
import { useEscape } from '@/hooks/useEscape';
import { readable } from '@/lib/agentFlow';
import { saveTool, toolFor, type Lookup } from '@/lib/agentLookups';
import { friendlyError } from '@/lib/friendlyError';

const said = (e: any) => friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e)).summary;
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';

function CopyText({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={BUTTON} onClick={() => void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 2000); })}>
      {done ? <Check className="h-3.5 w-3.5 text-green-700" /> : <Copy className="h-3.5 w-3.5" />} {done ? 'Copied' : label}
    </button>
  );
}

/** Lets Claude, VS Code and other AI apps ask a knowledge base, without Dagster or Designer. */
export function UseOutside({ projectId, lookup, onClose }: { projectId: string; lookup: Lookup; onClose: () => void }) {
  const client = useQueryClient();
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  const tool = toolFor(components, lookup)?.mcp_server_resource_key as string | undefined;
  const key = ['knowledge-outside', projectId, tool];
  const { data, error, isLoading, refetch } = useQuery({ queryKey: key, queryFn: () => knowledgeApi.outside(projectId, tool!), enabled: !!tool, staleTime: 0, retry: false, refetchOnWindowFocus: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEscape(() => { if (!busy) onClose(); });

  const go = async (what: string, does: () => Promise<string | null>) => {
    setBusy(what);
    setMessage(null);
    setProblem(null);
    try { setMessage(await does()); } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const prepare = () => go('tool', async () => {
    await saveTool(projectId, components, lookup);
    await useProjectStore.getState().loadProject(projectId, { silent: true });
    return null;
  });
  const change = (app: string, connect: boolean) => go(app, async () => {
    const r = await knowledgeApi.changeOutside(projectId, tool!, app, connect);
    client.setQueryData(key, data && { ...data, apps: r.apps });
    return r.message;
  });
  const apps = (data?.apps ?? []).filter((a) => a.found || a.connected || a.old);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label="Use it in other apps" className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">Use {readable(lookup.assetName)} in other apps</h2>
          <button type="button" onClick={onClose} disabled={!!busy} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-5 overflow-y-auto px-5 py-4 text-sm text-gray-700">
          <p>Ask Claude or another AI app a question, and it looks the answer up in here. It works when Designer is closed.</p>
          {!tool ? (
            <div>
              <p className="mb-2">It needs a small search tool first, the same one your agents would use.</p>
              <button type="button" onClick={prepare} disabled={!!busy} className={BUTTON}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {busy ? 'Adding it…' : 'Add the search tool'}</button>
            </div>
          ) : isLoading ? (
            <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking for your AI apps…</p>
          ) : error || !data ? (
            <p role="alert" className="text-red-700">{said(error)} <button type="button" onClick={() => refetch()} className="underline">Try again</button></p>
          ) : (
            <>
              <section aria-label="On this computer">
                <h3 className="font-medium text-gray-900">On this computer</h3>
                {apps.length > 0 ? (
                  <ul className="mt-1.5 divide-y divide-gray-100 rounded-md border border-gray-200">
                    {apps.map((a) => (
                      <li key={a.id} className="flex items-center gap-3 px-3 py-2">
                        <span className="min-w-0 flex-1 text-gray-900">{a.name}
                          {a.connected && <span className="ml-2 text-xs text-green-700">Connected</span>}
                          {a.old && <span className="ml-2 text-xs text-amber-700">Something changed since. Connect it again.</span>}
                        </span>
                        <button type="button" onClick={() => void change(a.id, !a.connected)} disabled={!!busy} aria-label={`${a.connected ? 'Remove from' : 'Connect'} ${a.name}`} className={BUTTON}>
                          {busy === a.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {a.connected ? 'Remove' : 'Connect'}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : <p className="mt-1">No AI app was found that Designer can set up.</p>}
                {message && <p role="status" className="mt-2 text-green-700">{message}</p>}
                {problem && <p role="alert" className="mt-2 break-words text-red-700">{problem}</p>}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-gray-500">Any other app that takes MCP servers: paste this in its settings.</span>
                  <CopyText text={data.paste} label="Copy the settings" />
                </div>
              </section>
              <section aria-label="For a teammate">
                <h3 className="font-medium text-gray-900">For a teammate</h3>
                {data.team ? (
                  <>
                    <p className="mt-1">Send them these settings to paste in their AI app. Each “YOUR …” is a key they fill in themselves: yours aren’t in there. They need <button type="button" onClick={() => openExternalUrl('https://docs.astral.sh/uv/getting-started/installation/')} className="text-primary underline">uv</button>, and the first question takes a few minutes.</p>
                    <div className="mt-2"><CopyText text={data.team} label="Copy settings for a teammate" /></div>
                  </>
                ) : <p className="mt-1">{data.only_here}</p>}
              </section>
            </>
          )}
          {!tool && problem && <p role="alert" className="text-red-700">{problem}</p>}
        </div>
      </div>
    </div>
  );
}
