import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, MessageSquare } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { toId, type Step } from '@/lib/agentFlow';
import { saveStepOfForm } from '@/lib/addStep';
import { askedIn, CHAT_NAMES, settledFor, type Chat } from '@/lib/approvalStep';
import { connectionsIn, fits } from '@/lib/connectionChoices';
import { installViaCli } from '@/lib/installViaCli';
import { connectionsApi } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { ComponentConfigModal } from './ComponentConfigModal';
import { notify } from './Notifications';

type Editing = { type: string; component: ComponentInstance | null; start?: Record<string, any> };

/** A Slack channel by its name; its ID when the app may not look that up. */
function ChannelName({ projectId, connection, channel }: { projectId: string; connection?: string; channel: string }) {
  const { data } = useQuery({
    queryKey: ['lookup', projectId, 'slack_channels', connection, '', channel], queryFn: () => connectionsApi.values(projectId, { what: 'slack_channels', connection: connection!, search: channel }),
    enabled: !!connection && !!channel, staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  return <>{data?.values.find((v) => v.id === channel)?.name ?? channel}</>;
}

/** Lets people answer an agent's question in Slack or Teams too: a step of its own, that watches where the agent keeps its questions. */
export function AskInChat({ step }: { step: Step }) {
  const project = useProjectStore((s) => s.currentProject);
  const [adding, setAdding] = useState<Chat | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  if (!project || project.is_dagster_plus || !step.approval_dir) return null;
  const folder = String(step.approval_dir);
  const asked = askedIn(project.components, folder);

  /** The project's only Slack or Teams connection, so nobody has to choose from one. */
  const only = (chat: Chat): Record<string, string> => {
    const wanted = [chat === 'slack_approval_gate' ? 'SlackResource' : 'MSTeamsResource'];
    const all = connectionsIn(project.components, wanted).filter((c) => fits(c, wanted));
    return all.length === 1 ? { resource_key: all[0].key } : {};
  };

  const add = async (chat: Chat) => {
    setAdding(chat);
    try {
      const r = await installViaCli(chat, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: project.id, config: {}, template_only: true }) });
      const body = await r.json().catch(() => ({}) as any);
      if (!r.ok) throw new Error(body.detail || 'It couldn’t be added');
      setEditing({ type: body.component_type, component: null, start: { asset_name: toId(`${folder.split('/').filter(Boolean).pop()}_${chat.split('_')[0]}`), target: 'agentic_pipeline', approval_dir: folder, ...only(chat) } });
    } catch (e) {
      notify.problem(e, { title: `${CHAT_NAMES[chat]} wasn’t added` });
    } finally {
      setAdding(null);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
      <MessageSquare className="h-3.5 w-3.5 text-gray-400" aria-hidden />
      {asked.map((a) => (
        <span key={a.id}>Also asked in {CHAT_NAMES[a.chat]}{a.channel && <>, in <ChannelName projectId={project.id} connection={a.connection} channel={a.channel} /></>}. <button type="button" className="text-primary hover:underline" onClick={() => { const component = project.components.find((c) => c.id === a.id)!; setEditing({ type: component.component_type, component }); }}>Change</button></span>
      ))}
      {(Object.keys(CHAT_NAMES) as Chat[]).filter((c) => !asked.some((a) => a.chat === c)).map((c) => (
        <button key={c} type="button" disabled={!!adding} onClick={() => void add(c)} className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          {adding === c && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}Also ask in {CHAT_NAMES[c]}
        </button>
      ))}
      {editing && <ComponentConfigModal component={editing.component} componentType={editing.type} initialAttributes={editing.start} settled={settledFor(editing.component?.attributes ?? editing.start)} onSave={(component) => saveStepOfForm(project.id, component, () => setEditing(null))} onClose={() => setEditing(null)} />}
    </div>
  );
}
