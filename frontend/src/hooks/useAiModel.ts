import { useEffect, useMemo, useState } from 'react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { onAiProvidersChanged } from '@/components/SettingsDialog';
import { availableModels, type ModelOption } from '@/lib/aiModels';

// Same ordering/rationale as DagsterAIBar's copy of this list: first available-per-provider entry becomes the default.
const AI_MODEL_OPTIONS: ModelOption[] = [
  { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6 (recommended)' },
  { value: 'claude-opus-5-6', label: 'Claude Opus 5.6 (highest quality)' },
  { value: 'gpt-5.4-mini', label: 'GPT-5.4 mini (recommended)' },
  { value: 'gpt-5.5', label: 'GPT-5.5 (highest quality, slower)' },
  { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest)' },
  // Your own Claude Code install: no API key needed (turned on in Settings).
  { value: 'claude-code', label: 'Claude Code (no API key)' },
];

/** The AI models that can answer here, and the picked one. `loaded` is false until it is known which can. */
export function useAiModel(open: boolean) {
  const [providers, setProviders] = useState<AiProvidersStatus | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const load = () => aiApi.providers().then((d) => { if (!cancelled) setProviders(d); }).catch(() => {});
    load();
    const unsubscribe = onAiProvidersChanged(load);
    return () => { cancelled = true; unsubscribe(); };
  }, [open]);
  const models = useMemo(() => availableModels(AI_MODEL_OPTIONS, providers), [providers]);
  const [picked, setModel] = useState(AI_MODEL_OPTIONS[0].value);
  const model = models.some((m) => m.value === picked) ? picked : models[0]?.value ?? '';
  return { models, model, setModel, loaded: !!providers };
}
