import { useQuery } from '@tanstack/react-query';
import { Wand2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isPipelineComponentType, openRecipeEditor } from '@/lib/recipeEditor';
import { assetsApi } from '@/services/api';

/** On the data of a table that is made by saved steps: says so, and opens them. Without it the table looks like it has none. */
export function SavedStepsNote({ projectId, assetKey, onOpen }: { projectId: string; assetKey: string; onOpen: () => void }) {
  const component = useProjectStore((s) => s.currentProject?.components.find((c) => isPipelineComponentType(c.component_type) && c.attributes?.asset_name === assetKey));
  const { data: recipe } = useQuery({
    queryKey: ['saved-steps', projectId, component?.id, component?.attributes],
    queryFn: () => assetsApi.getPipelineRecipe(projectId, component!.id),
    enabled: !!component,
    retry: false,
  });
  const count = recipe?.editable ? recipe.steps.reduce((n, s) => n + s.op_count, 0) || recipe.operations.length : 0;
  if (!component || !count) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-gray-200 bg-gray-50 px-6 py-2 text-sm text-gray-700">
      <span>{count === 1 ? 'One saved step makes this table.' : `${count} saved steps make this table.`}</span>
      <button type="button" onClick={() => { onOpen(); openRecipeEditor(component.id); }} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-gray-700 hover:bg-gray-100">
        <Wand2 className="h-3.5 w-3.5" /> See and change them
      </button>
    </div>
  );
}
