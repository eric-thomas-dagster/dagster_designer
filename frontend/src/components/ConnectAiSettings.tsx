import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CheckCircle2, Copy } from 'lucide-react';
import { mcpApi, type AiApp, type McpConnection } from '@/services/api';
import { notify } from './Notifications';

const EXAMPLES = [
  'Build a project that reads orders.csv from my Downloads folder and totals sales by region every morning at 7.',
  'Here are my notes from a customer call. Build a demo of what they asked for, with made-up data.',
  'Why did my last run fail? Fix it.',
];

function CopyBlock({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      notify.error('Could not copy. Select the text and copy it instead.');
    }
  };
  return (
    <div className="mt-2 flex items-start gap-2 rounded-md border border-gray-200 bg-gray-50 p-2">
      <pre className="min-w-0 flex-1 select-all overflow-x-auto whitespace-pre-wrap break-all text-xs text-gray-800">{text}</pre>
      <button type="button" onClick={copy} aria-label={label} title={label} className="shrink-0 rounded p-1 text-gray-500 hover:bg-gray-200 hover:text-gray-800">
        {copied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
      </button>
    </div>
  );
}

/** One coding app: a button when it is on this computer, else the command for later. */
function CodingApp({ app, onChange }: { app: AiApp; onChange: (apps: AiApp[]) => void }) {
  const [busy, setBusy] = useState(false);
  const change = async (connect: boolean) => {
    setBusy(true);
    try {
      onChange(await mcpApi.changeApp(app.id, connect));
      notify.success(connect ? `${app.name} can use Designer now. Start a new conversation in it to see it.` : `${app.name} no longer uses Designer.`);
    } catch (e) {
      notify.problem(e, { title: connect ? `Designer wasn’t added to ${app.name}` : `Designer wasn’t taken out of ${app.name}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="px-4 py-3" aria-label={app.name}>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold text-gray-900">{app.name}</h3>
        {app.connected && <span className="flex items-center gap-1.5 text-green-700"><CheckCircle2 className="h-4 w-4 shrink-0" /> Connected</span>}
        {app.found && (app.connected
          ? <button type="button" onClick={() => change(false)} disabled={busy} className="ml-auto text-gray-600 underline hover:text-gray-900 disabled:opacity-50">{busy ? 'Disconnecting…' : 'Disconnect'}</button>
          : <button type="button" onClick={() => change(true)} disabled={busy} className="ml-auto rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {busy ? 'Connecting…' : app.elsewhere ? 'Connect to this Designer' : 'Connect'}
            </button>)}
      </div>
      {app.elsewhere && <p className="mt-1">It is connected to a Designer at another address.</p>}
      {!app.found && <p className="mt-1">Not found on this computer. <a href={app.get} target="_blank" rel="noreferrer" className="text-primary underline">Get it</a>, then come back.</p>}
    </section>
  );
}

/** Settings > Use from other AI apps: let Claude (or another AI app on this computer) build in Designer. */
export function ConnectAiSettings() {
  const [busy, setBusy] = useState(false);
  const queryClient = useQueryClient();
  // Apps are also connected, or installed, outside this screen: keep looking while it is open.
  const { data: info, isError } = useQuery({
    queryKey: ['mcp-connection'], queryFn: mcpApi.connection, staleTime: 0, refetchInterval: 3000, refetchOnWindowFocus: true, retry: false,
  });
  const setInfo = async (next: McpConnection) => {
    await queryClient.cancelQueries({ queryKey: ['mcp-connection'] }); // an answer from before the change
    queryClient.setQueryData(['mcp-connection'], next);
  };

  const connect = async () => {
    setBusy(true);
    try {
      const { message } = await mcpApi.connectClaudeDesktop();
      notify.success(message);
      await setInfo(await mcpApi.connection());
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'Could not add Designer to Claude Desktop.');
    } finally {
      setBusy(false);
    }
  };

  if (isError && !info) return <p className="text-sm text-gray-600">These details could not be loaded. Close settings and try again.</p>;
  if (!info) return <p className="text-sm text-gray-500">Loading…</p>;

  return (
    <div className="space-y-5 text-sm text-gray-700">
      <p>
        This is the other way round: you chat in Claude, Codex or another AI app, and it builds here. Keep Designer open while it works.
      </p>

      <section className="rounded-lg border border-gray-200 p-4">
        <h3 className="font-semibold text-gray-900">Claude Desktop</h3>
        {info.claude_desktop_connected ? (
          <p className="mt-1 flex items-center gap-1.5 text-green-700">
            <CheckCircle2 className="h-4 w-4 shrink-0" /> Added. If you don't see it in Claude, quit Claude completely and open it again.
          </p>
        ) : info.claude_desktop_found ? (
          <>
            <p className="mt-1">Adds Designer to Claude's settings. Anything already there stays.</p>
            <button
              type="button"
              onClick={connect}
              disabled={busy}
              className="mt-3 rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? 'Adding…' : 'Add to Claude Desktop'}
            </button>
          </>
        ) : (
          <p className="mt-1">Claude Desktop wasn't found on this computer. Install it from claude.ai/download, open it once, then come back.</p>
        )}
      </section>

      <div className="divide-y divide-gray-200 rounded-lg border border-gray-200">
        {info.apps.map((app) => <CodingApp key={app.id} app={app} onChange={(apps) => setInfo({ ...info, apps })} />)}
      </div>

      <section>
        <h3 className="font-semibold text-gray-900">Then try asking</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {EXAMPLES.map((e) => <li key={e}>{e}</li>)}
        </ul>
      </section>

      <details>
        <summary className="cursor-pointer font-medium text-gray-900">An app that isn’t here, and what they can do</summary>
        <p className="mt-2">Any app on this computer that supports MCP can connect to this address:</p>
        <CopyBlock text={info.address} label="Copy the address" />
        <p className="mt-3">To connect in a terminal instead of with a button:</p>
        {info.apps.map((a) => a.command && <CopyBlock key={a.id} text={a.command} label={`Copy the command for ${a.name}`} />)}
        <p className="mt-3">Apps that start a program instead take these settings:</p>
        <CopyBlock text={info.claude_desktop_config} label="Copy the settings" />
        <ul className="mt-3 space-y-1.5">
          {info.tools.map((t) => (
            <li key={t.title}><span className="font-medium text-gray-900">{t.title}.</span> {t.description}</li>
          ))}
        </ul>
        <p className="mt-3">
          The values of your passwords and keys are never shown to the AI, only their names. Your data rows are, when it previews a step.
          ChatGPT and claude.ai in a browser can't reach your computer, so they can't connect here.
        </p>
      </details>
    </div>
  );
}
