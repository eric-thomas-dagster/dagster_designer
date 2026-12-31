import { useState } from 'react';
import { Loader2, Pencil } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { openSettings } from './SettingsDialog';
import { agentsApi, authoredApi, type DeployedAgent } from '@/services/api';
import type { ConfigureAuthoringPayload } from './AddComponentModal';

export type EditLive = (change: ConfigureAuthoringPayload) => void;

/** Opens an agent that is live on Dagster+ in the editor local ones have. Saving there makes a draft. */
export function EditLiveAgent({ projectId, agent, onEdit, className }: { projectId: string; agent: DeployedAgent; onEdit: EditLive; className: string }) {
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState('');
  const edit = async () => {
    setOpening(true);
    setProblem('');
    try {
      const [attributes, { type, schema }] = await Promise.all([agentsApi.deployedSettings(projectId, agent.code_location, agent.name), authoredApi.libraryType(projectId, 'agentic_pipeline')]);
      onEdit({
        componentType: type, displayName: readable(agent.name), changes: agent.name, isAgent: true, initialAttributes: attributes, location: agent.code_location, deployment: null, target: 'cloud_draft',
        schema: { type, name: agent.name, module: '', description: '', category: 'ai', attributes: {}, schema } as ConfigureAuthoringPayload['schema'],
        availableAssets: [], availableJobs: [], availableSchedules: [], availableSensors: [],
      });
    } catch (e: any) {
      setProblem(e?.response?.data?.detail || 'Its settings could not be read. Try again.');
    } finally {
      setOpening(false);
    }
  };
  return (
    <div className="relative">
      <button type="button" onClick={() => void edit()} disabled={opening} aria-label={`Edit ${readable(agent.name)}`} title="Edit. The change becomes a pull request." className={`${className} disabled:opacity-50`}>
        {opening ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Pencil className="h-3.5 w-3.5" aria-hidden />} Edit
      </button>
      {problem && !opening && (
        <div role="alert" className="absolute right-0 top-full z-20 mt-1 w-80 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 shadow-lg">
          <p className="break-words">{problem.replace(' (Settings, GitHub)', '').split(/(https:\/\/\S+)/).map((t, i) => (i % 2 ? <a key={i} href={t} target="_blank" rel="noreferrer" className="break-all underline">{t.replace('https://github.com/', '')}</a> : t))}</p>
          <p className="mt-2 flex gap-3">
            {/sign in to github/i.test(problem) && <button type="button" onClick={() => openSettings('github')} className="font-medium text-primary underline">Sign in to GitHub</button>}
            <button type="button" onClick={() => setProblem('')} className="text-primary underline">Close</button>
          </p>
        </div>
      )}
    </div>
  );
}
