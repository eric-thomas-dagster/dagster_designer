import { useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import type { TransformSuggestion } from '@/lib/transformSuggestions';

/**
 * "Suggested next" in the Transform sidebar: the suggestions read off the current result, so the list changes as steps
 * are added (a fixed issue drops out, a follow-on such as sorting a summary appears). One click applies one.
 */
export function SuggestedNext({
  suggestions,
  onApply,
  onDismiss,
  limit = 4,
}: {
  suggestions: TransformSuggestion[];
  onApply: (s: TransformSuggestion) => void;
  onDismiss: (id: string) => void;
  /** How many show before "Show more": fewer once the recipe has steps, so the steps get the room. */
  limit?: number;
}) {
  const [showAll, setShowAll] = useState(false);
  if (suggestions.length === 0) return null;
  const shown = showAll ? suggestions : suggestions.slice(0, limit);
  return (
    <div className="mb-3 rounded-lg border border-violet-200 bg-violet-50/40 p-2">
      <div className="flex items-center gap-1.5 px-1 pb-1.5 text-xs font-medium text-violet-800">
        <Sparkles className="w-3.5 h-3.5" /> Suggested next
      </div>
      <div className="space-y-1">
        {shown.map((s) => (
          <div key={s.id} className="group flex items-start gap-1 rounded-md bg-white border border-violet-100 hover:border-violet-300">
            <button onClick={() => onApply(s)} className="flex-1 min-w-0 text-left px-2 py-1.5" title={s.description}>
              <div className="text-xs font-medium text-gray-900 leading-tight">{s.title}</div>
              <div className="text-[11px] text-gray-500 leading-snug line-clamp-2">{s.description}</div>
            </button>
            <button
              onClick={() => onDismiss(s.id)}
              className="p-1 mt-1 mr-0.5 text-gray-300 hover:text-gray-500 opacity-0 group-hover:opacity-100"
              aria-label={`Dismiss: ${s.title}`}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ))}
      </div>
      {suggestions.length > limit && (
        <button onClick={() => setShowAll((v) => !v)} className="mt-1 px-1 text-[11px] text-violet-700 hover:text-violet-900">
          {showAll ? 'Show fewer' : `Show ${suggestions.length - limit} more`}
        </button>
      )}
    </div>
  );
}
