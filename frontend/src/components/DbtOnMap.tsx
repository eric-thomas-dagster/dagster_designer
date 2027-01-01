import { useQuery } from '@tanstack/react-query';
import { FileCode, FileText, GitCommit, ListOrdered, Wand2 } from 'lucide-react';
import { projectsApi } from '@/services/api';
import { openDbtSteps } from '@/lib/recipeEditor';

const BUTTON = 'inline-flex items-center gap-1.5 rounded border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50';

/** What you can do with a dbt model from the map: change it where it lives, or build on it. */
export function DbtOnMap({ projectId, assetKey, onOpenFile, onNewModel, onCommit }: {
  projectId: string; assetKey: string; onOpenFile?: (path: string) => void; onNewModel: () => void; onCommit: () => void;
}) {
  const { data } = useQuery({ queryKey: ['dbt-of-asset', projectId, assetKey], queryFn: () => projectsApi.dbtModelOfAsset(projectId, assetKey), retry: false });
  const model = data?.model, steps = data?.steps;
  return (
    <section className="space-y-2 rounded-md border border-gray-200 bg-gray-50 p-3">
      <p className="text-xs text-gray-600">
        {model?.sent_to ? `dbt makes this. Its files are in ${model.sent_to}, so changes go there as a pull request.` : 'dbt makes this. The details further down only change how it shows on the map.'}
      </p>
      <div className="flex flex-wrap gap-2">
        {model?.made_with_steps && (
          <button type="button" className={BUTTON} onClick={() => openDbtSteps({ dbtPath: model.dbt_path, model: model.unique_id })}><ListOrdered className="h-3.5 w-3.5" /> Edit steps</button>
        )}
        {model?.file && onOpenFile && <button type="button" className={BUTTON} title={model.file} onClick={() => onOpenFile(model.file!)}><FileText className="h-3.5 w-3.5" /> Open SQL</button>}
        {model && steps && (
          <button type="button" className={BUTTON} title="A new dbt model that reads this one" onClick={() => openDbtSteps({ dbtPath: model.dbt_path, start: model.unique_id })}><Wand2 className="h-3.5 w-3.5" /> Build on it</button>
        )}
        <button type="button" className={BUTTON} onClick={onNewModel}><FileCode className="h-3.5 w-3.5" /> New model</button>
        {!model?.sent_to && <button type="button" className={BUTTON} onClick={onCommit}><GitCommit className="h-3.5 w-3.5" /> Commit</button>}
      </div>
    </section>
  );
}
