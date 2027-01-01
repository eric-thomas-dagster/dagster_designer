import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Plug, RefreshCw } from 'lucide-react';
import { assetsApi, connectionsApi, type PipelineRecipeStep } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { DATABASES } from '@/lib/connectionChoices';
import { readable } from '@/lib/agentFlow';
import { ConnectionField } from './ConnectionField';
import { ConnectionForm } from './ConnectionForm';
import { CreateEnvVarForm } from './ingestion-wizard/EnvVarPicker';

const TABLES = [...DATABASES, 'SQLUrlResource'];

/** The step that couldn't read through its connection: this one, or an earlier one it reads. Nothing when something else is wrong. */
export function stepInTrouble(error: string | null, steps: PipelineRecipeStep[] = []): PipelineRecipeStep | undefined {
  const empty = / has no value yet\.?$/.test(error ?? '');
  const named = /^(?:Step (.+?), which this step reads, failed|Couldn't read the data step (.+?) starts from):/.exec(error ?? '');
  const step = named && steps.find((s) => s.id === (named[1] ?? named[2]));
  return step && (empty || (named[2] && step.connection)) ? step : undefined;
}

/** In place of the rows when a step can't read them: fill in its connection, pick another, or set one up. Then the rows load. */
export function StepNeedsConnection({ projectId, componentId, step, error, onReady }: {
  projectId: string; componentId: string; step: PipelineRecipeStep; error: string; onReady: () => void;
}) {
  const [using, setUsing] = useState(step.connection ?? '');
  const [filling, setFilling] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data, isLoading, refetch } = useQuery({ queryKey: ['connections', projectId, 'step', using], queryFn: () => connectionsApi.list(projectId), staleTime: 0 });
  const found = data?.connections.find((c) => c.connection === using);
  const missing = /(\w+) has no value yet\.?$/.exec(error)?.[1];
  const pick = choosing || (!isLoading && !found);

  const use = async (connection: string) => {
    if (!connection || connection === using) return;
    setSaving(true);
    setProblem(null);
    try {
      await assetsApi.useStepConnection(projectId, componentId, step.index, connection);
      await useProjectStore.getState().loadProject(projectId);
      setUsing(connection);
      setChoosing(false);
      onReady();
    } catch (e: any) {
      setProblem(e.response?.data?.detail ?? e.message);
    } finally {
      setSaving(false);
    }
  };

  const title = !using ? 'This step needs a connection' : missing ? `“${using}” isn't filled in yet` : !isLoading && !found ? `There is no connection “${using}” here` : `Can't read from “${using}” yet`;
  return (
    <div className="flex h-full items-center justify-center p-4">
      <section aria-label="Connection for this step" className="w-full max-w-lg rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
        <div className="flex items-start gap-3">
          <Plug className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-gray-900">{title}</h3>
            <p className="mt-1 text-sm text-gray-600">{`${readable(step.id)} gets its rows from there. Once it works, they show up here.`}</p>
            {!missing && found && <p className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-xs text-gray-500">{error}</p>}
            {found && (
              <div className="mt-4 flex flex-wrap gap-2">
                {found.catalog_id && <button type="button" onClick={() => setFilling(true)} className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-accent">{missing ? 'Fill it in' : 'Check its settings'}</button>}
                {!choosing && <button type="button" onClick={() => setChoosing(true)} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Use another connection</button>}
                {!missing && <button type="button" onClick={onReady} className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"><RefreshCw className="h-3.5 w-3.5" />Try again</button>}
              </div>
            )}
            {missing && !isLoading && !found?.catalog_id && <CreateEnvVarForm projectId={projectId} initialName={missing} onCreated={onReady} onCancel={() => setChoosing(true)} />}
            {pick && !isLoading && (
              <div className="mt-4">
                <p className="mb-1.5 text-sm font-medium text-gray-900">Pick one, or set up a new one</p>
                <ConnectionField value={found ? using : ''} onChange={(c) => void use(c)} wanted={['sql', 'jdbc', 'table', 'ref'].includes(step.source_kind ?? '') ? TABLES : undefined} />
              </div>
            )}
            {(saving || isLoading) && <p className="mt-3 inline-flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />{saving ? 'Saving…' : 'Looking at your connections…'}</p>}
            {problem && <p role="alert" className="mt-3 text-sm text-red-700">{problem}</p>}
          </div>
        </div>
      </section>
      {filling && found?.catalog_id && (
        <ConnectionForm projectId={projectId} componentId={found.catalog_id} title={`${found.connection} connection`} step={found.step} onClose={() => { setFilling(false); void refetch(); }}
          onSaved={() => { setFilling(false); onReady(); }} />
      )}
    </div>
  );
}
