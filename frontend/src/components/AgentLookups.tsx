import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { ADDING_HINT } from '@/lib/addStep';
import { libraryProblem, lookupsIn, RUNS, saveTool, toolFor, toolSettings, usesTool, withLookup, type Lookup } from '@/lib/agentLookups';
import { friendlyError } from '@/lib/friendlyError';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { confirmDialog } from './Notifications';

/** The knowledge bases and graphs an agent may look things up in. Ticking one sets up its search tool. */
export function AgentLookups({ attributes, onChange }: {
  attributes: Record<string, any>;
  onChange: (changed: Record<string, any>) => void;
}) {
  const project = useProjectStore((s) => s.currentProject);
  const loadProject = useProjectStore((s) => s.loadProject);
  const update = useUpgradeLibrary(project?.id);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  if (!project) return null;
  const lookups = [...lookupsIn(project.components), RUNS];

  const toggle = async (lookup: Lookup, on: boolean) => {
    const name = toolSettings(project.components, lookup).mcp_server_resource_key;
    setProblem(null);
    if (!on || toolFor(project.components, lookup)) return onChange(withLookup(attributes, name, on));
    setBusy(lookup.assetName);
    try {
      const old = await libraryProblem(project.id);
      if (old) {
        if (!old.canUpdate) throw new Error(old.message);
        if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return;
        await update.mutateAsync();
      }
      const tool = await saveTool(project.id, project.components, lookup);
      onChange(withLookup(attributes, tool, true));
      await loadProject(project.id);
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
    } finally {
      setBusy(null);
    }
  };

  return (
    <fieldset disabled={!!busy}>
      <legend className="text-sm font-medium text-gray-700 mb-1">What can it look things up in?</legend>
      <div className="space-y-1">
          {lookups.map((l) => (
            <label key={`${l.kind}:${l.assetName}`} className="flex items-center gap-2 text-sm text-gray-800">
              {busy === l.assetName ? <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" /> : (
                <input type="checkbox" checked={usesTool(attributes, toolSettings(project.components, l).mcp_server_resource_key)} onChange={(e) => void toggle(l, e.target.checked)} />
              )}
              <span className="flex-1 truncate" title={l.assetName}>{l.assetName}</span>
              <span className="text-xs text-gray-500">{{ graph: 'Knowledge graph', knowledge: 'Knowledge base', runs: 'What ran, what failed' }[l.kind]}</span>
            </label>
          ))}
      </div>
      {lookups.length === 1 && <p className="mt-1 text-xs text-gray-500">Knowledge bases and graphs you make under AI &amp; ML show up here too.</p>}
      {busy && <p className="mt-1 text-xs text-gray-500">{ADDING_HINT}</p>}
      {problem && <p role="alert" className="mt-1 text-xs text-red-700 whitespace-pre-wrap break-words">{problem}</p>}
    </fieldset>
  );
}
