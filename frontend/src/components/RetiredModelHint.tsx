import { retiredGemini } from '@/lib/aiModels';

/** Under a model field: says when Google has retired the model. The project keeps its model until the person changes it. */
export function RetiredModelHint({ model }: { model: string | null | undefined }) {
  const instead = retiredGemini(model);
  if (!instead) return null;
  return <p role="note" className="mt-1 text-[11px] font-normal text-amber-700">Google has retired {model?.trim()}. Use {instead} instead.</p>;
}
