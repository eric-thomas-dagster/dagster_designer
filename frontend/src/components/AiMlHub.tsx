import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Sparkles, FileText, BrainCircuit, Search, ShieldCheck, Film, Mic, Loader2, Wand2, MessagesSquare } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { notify } from './Notifications';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { DocumentExtractionWizard } from './DocumentExtractionWizard';
import { DocumentExtractorConfigStep } from './DocumentExtractorConfigStep';
import { OcrExtractorConfigStep } from './OcrExtractorConfigStep';
import { ClassificationWizard } from './ClassificationWizard';
import { ClassifierConfigStep } from './ClassifierConfigStep';
import { SingleComponentWizard } from './SingleComponentWizard';
import { VideoSceneConfigStep } from './VideoSceneConfigStep';
import { VideoFrameExtractConfigStep } from './VideoFrameExtractConfigStep';
import { VideoAudioExtractConfigStep } from './VideoAudioExtractConfigStep';
import { VideoMetadataConfigStep } from './VideoMetadataConfigStep';
import { AudioDiarizedConfigStep } from './AudioDiarizedConfigStep';
import { AudioTranscriberConfigStep } from './AudioTranscriberConfigStep';
import { MlflowInferenceConfigStep } from './MlflowInferenceConfigStep';
import { AutoMLConfigStep } from './AutoMLConfigStep';
import { LlmJudgeConfigStep } from './LlmJudgeConfigStep';
import { ContextEngineeringConfigStep } from './ContextEngineeringConfigStep';
import { RagQueryConfigStep } from './RagQueryConfigStep';
import { KnowledgeBaseHealth } from './KnowledgeBaseHealth';
import { SqlTransformConfigStep } from './SqlTransformConfigStep';
import { TransformSourcePicker } from './TransformSourcePicker';
import { JoinConfigStep } from './JoinConfigStep';
import { DataPreviewModal } from './DataPreviewModal';
import { ComponentConfigModal } from './ComponentConfigModal';
import { extractComponentId } from '@/lib/componentId';
import { API_BASE } from '@/services/api';
import { installViaCli } from '../lib/installViaCli';

interface HubCard {
  id: string;
  label: string;
  description: string;
  icon: any;
  count: number;
  status: 'ready' | 'soon';
}

// Real component counts from the manifest's "ai" category (130 total),
// split by natural tag groupings -- see the session notes in
// genie_service.py's agents_pipelines_component_ids and this file's own
// history for how these were derived. Kept as a flat list here (not
// re-fetched from the manifest) since it only drives card copy/counts,
// not functional filtering.
// Cards that install a component and open its bespoke step straight away, instead of a wizard.
const RAG_CARD_COMPONENTS: Record<string, string> = { rag: 'context_engineering_pipeline', rag_query: 'rag_pipeline' };

const CARDS: HubCard[] = [
  {
    id: 'agents_pipelines',
    label: 'Agents & Pipelines',
    description: 'Describe what it should do in plain English — Dagster AI picks the right agent framework or whole-pipeline component and drafts the config.',
    icon: Sparkles,
    count: 16,
    status: 'ready',
  },
  {
    id: 'document_extraction',
    label: 'Document Extraction',
    description: 'OCR, invoices, receipts, contracts, resumes, and more — point at a source, then attach the extraction rules.',
    icon: FileText,
    count: 24,
    status: 'ready',
  },
  {
    id: 'classic_ml',
    label: 'Classic ML / Inference',
    description: 'Classify, score, or train — the wizard asks if you have labeled data first, then picks between AutoML, judging with an LLM, or scoring an existing model. BigQuery ML still falls back to the raw form.',
    icon: BrainCircuit,
    count: 15,
    status: 'ready',
  },
  {
    id: 'rag',
    label: 'RAG & Vector Search',
    description: 'Build a governed knowledge base — chunk, classify, embed, and index raw text. Combine as many sources as you want (support tickets, contracts, call transcripts, ...) into one searchable store.',
    icon: Search,
    count: 11,
    status: 'ready',
  },
  {
    id: 'rag_query',
    label: 'Query a Knowledge Base',
    description: 'Answer questions from a knowledge base you built — pick it, point at the questions, choose a model. The retriever is matched to how the knowledge base was embedded.',
    icon: MessagesSquare,
    count: 1,
    status: 'ready',
  },
  {
    id: 'video_scene',
    label: 'Video',
    description: 'Scene understanding, frame extraction, audio extraction, or metadata — point at a folder of videos, pick what you need.',
    icon: Film,
    count: 10,
    status: 'ready',
  },
  {
    id: 'hitl',
    label: 'HITL / Governance',
    description: 'Human approval gates, audit trails, remediation workflows.',
    icon: ShieldCheck,
    count: 8,
    status: 'soon',
  },
  {
    id: 'audio',
    label: 'Audio & Speech',
    description: 'Transcription — with or without speaker labels, local or cloud — point at a folder of audio files, pick what you need.',
    icon: Mic,
    count: 3,
    status: 'ready',
  },
  {
    id: 'sql_transform',
    label: 'Transform / Clean Data',
    description: "Filter, dedupe, group-by, clean up strings — in-warehouse SQL, no data movement. Pick an asset already in this project, or connect a resource or connection string first. Joining in a second asset lives here too, once you're in the builder.",
    icon: Wand2,
    count: 1,
    status: 'ready',
  },
];

/**
 * Single discoverable home for every curated AI/ML builder. Exists
 * because burying each one behind either the Component Palette's "ai"
 * category or its own graph-toolbar button doesn't scale past one or
 * two of these -- confirmed live with Agents & Pipelines needing a
 * dedicated toolbar button just to stop being missed entirely. One nav
 * tab, one card per bin, each opening its own builder -- new bins get
 * added as cards here as they're built, not as new nav tabs.
 */
export function AiMlHub() {
  const { currentProject, loadProject } = useProjectStore();
  const [openBuilder, setOpenBuilder] = useState<string | null>(null);
  const [pendingConfig, setPendingConfig] = useState<{ componentType: string; initialAttributes?: Record<string, any>; sourcePath?: string } | null>(null);
  const [installingRag, setInstallingRag] = useState(false);

  // Live component counts for the scoped builders (the static numbers above are only the fallback while the manifest
  // can't be reached), so a card's count tracks the catalog instead of drifting.
  const { data: builderCounts } = useQuery<{ id: string; count: number }[]>({
    queryKey: ['genie-builders'],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/ai/builders`);
      return res.ok ? res.json() : [];
    },
    staleTime: 10 * 60 * 1000,
  });
  const cards = useMemo(() => {
    const counts = new Map((builderCounts || []).map((b) => [b.id, b.count]));
    return CARDS.map((c) => (counts.has(c.id) && counts.get(c.id)! > 0 ? { ...c, count: counts.get(c.id)! } : c));
  }, [builderCounts]);
  const hasKnowledgeBase = (currentProject?.components || []).some((c) => {
    const id = extractComponentId(c.component_type);
    return id === 'context_engineering_pipeline' || id === 'context_receipt_store';
  });
  // Transform's real "existing asset" path opens the actual DataPreviewModal
  // (the same live-preview-driven visual builder the graph's own Transform
  // button opens) directly against the picked asset, instead of a reduced
  // form that can't match its capability.
  const [transformAssetKey, setTransformAssetKey] = useState<string | null>(null);
  // Pre-fills the Join builder's left asset when handed off from the
  // Transform UI's "Join in another asset" prompt; left empty (undefined)
  // when opened fresh from the Join Data card, where both sides start
  // unpicked.
  const [joinPrefillLeftAssetKey, setJoinPrefillLeftAssetKey] = useState<string | undefined>(undefined);

  // context_engineering_pipeline owns its OWN source picking (an asset in
  // this project, or query a warehouse directly) -- routing it through
  // SingleComponentWizard's step 1 would force a CSV/asset pick before
  // ever reaching that screen, hiding the warehouse path behind a gate
  // with no way to skip it. Install straight in, no source pre-picked.
  const handleOpenRag = async (componentId: string) => {
    if (!currentProject || installingRag) return;
    setInstallingRag(true);
    try {
      const res = await installViaCli(componentId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
      });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body.detail || 'Install failed');
      // The CLI now reports `dagster_community_components.<Class>` (no `.components.<id>.` segment), which
      // extractComponentId can't map back to an id -- the guided step never matched and the plain modal opened.
      // The response also carries the short id, which is what the step routing and /templates/configure use.
      setPendingConfig({ componentType: body.component_id || componentId, initialAttributes: {} });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notify.error(`Failed to open knowledge base builder: ${msg}`);
    } finally {
      setInstallingRag(false);
    }
  };

  if (!currentProject) {
    return (
      <div className="p-8 text-center text-sm text-gray-500">
        Open a project to use the AI/ML builders.
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-gray-50">
      <div className="px-8 py-6 space-y-6">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">AI &amp; ML</h2>
          <p className="text-sm text-gray-500 mt-1">
            Curated, guided builders for the AI/ML catalog and for cleaning up data before it gets there — describe or configure what you need instead of hunting through a component list.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {cards.map((card) => {
            const Icon = card.icon;
            const disabled = card.status === 'soon';
            return (
              <button
                key={card.id}
                onClick={() => !disabled && (RAG_CARD_COMPONENTS[card.id] ? handleOpenRag(RAG_CARD_COMPONENTS[card.id]) : setOpenBuilder(card.id))}
                disabled={disabled || (!!RAG_CARD_COMPONENTS[card.id] && installingRag)}
                className={`text-left p-4 rounded-lg border flex items-start gap-3 transition-all ${
                  disabled
                    ? 'bg-gray-100 border-gray-200 opacity-60 cursor-not-allowed'
                    : 'bg-white border-gray-200 hover:border-blue-300 hover:shadow-sm'
                }`}
              >
                <div className={`w-9 h-9 rounded-md flex items-center justify-center flex-shrink-0 ${disabled ? 'bg-gray-200' : 'bg-violet-50 border border-violet-100'}`}>
                  {RAG_CARD_COMPONENTS[card.id] && installingRag ? (
                    <Loader2 className="w-4.5 h-4.5 text-violet-600 animate-spin" />
                  ) : (
                    <Icon className={`w-4.5 h-4.5 ${disabled ? 'text-gray-400' : 'text-violet-600'}`} />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-medium text-gray-900">{card.label}</span>
                    <span className="text-xs text-gray-400">{card.count}</span>
                    {disabled && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-500">Coming soon</span>
                    )}
                  </div>
                  <p className="text-xs text-gray-500 mt-0.5">{card.description}</p>
                </div>
              </button>
            );
          })}
        </div>

        {hasKnowledgeBase && currentProject && <KnowledgeBaseHealth projectId={currentProject.id} />}
      </div>

      {openBuilder === 'agents_pipelines' && (
        <AgentPipelineBuilder onClose={() => setOpenBuilder(null)} />
      )}

      {openBuilder === 'document_extraction' && (
        <DocumentExtractionWizard
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes, sourcePath) => {
            setPendingConfig({ componentType, initialAttributes, sourcePath });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'classic_ml' && (
        <ClassificationWizard
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes) => {
            setPendingConfig({ componentType, initialAttributes });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'video_scene' && (
        <SingleComponentWizard
          title="Video — point at your videos"
          icon={Film}
          sourceHint="Pick an existing DataFrame of video paths already in this project, or connect a new folder."
          pathPlaceholder="s3://my-bucket/videos/**/*.mp4"
          targetOptions={[
            { id: 'video_scene_summarizer', label: 'Understand scenes', description: 'Detect scene changes and summarize each one with a vision-LLM call — a table of contents for the video.' },
            { id: 'video_frame_extract_asset', label: 'Extract frames', description: 'Pull N frames per video as image files (every N seconds/frames, or a fixed count) — no LLM call.' },
            { id: 'video_audio_extract_asset', label: 'Extract audio track', description: 'Pull just the audio out of each video via ffmpeg, for feeding into a transcriber.' },
            { id: 'video_metadata_extractor', label: 'Get metadata', description: 'Container + stream metadata (duration, resolution, codec, ...) via ffprobe — no LLM call.' },
          ]}
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes) => {
            setPendingConfig({ componentType, initialAttributes });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'audio' && (
        <SingleComponentWizard
          title="Audio — point at your audio files"
          icon={Mic}
          sourceHint="Pick an existing DataFrame of audio paths already in this project (e.g. video_audio_extract_asset's output), or connect a new folder."
          pathPlaceholder="s3://my-bucket/calls/**/*.mp3"
          targetOptions={[
            { id: 'audio_diarized_transcriber', label: 'Transcribe with speaker labels', description: 'Who said what, when — segments per speaker turn. Google Cloud Speech or local pyannote+Whisper.' },
            { id: 'audio_transcriber', label: 'Transcribe (local Whisper)', description: 'Plain transcript, no speaker labels — runs fully locally via OpenAI\'s Whisper model, no API key.' },
            { id: 'litellm_audio_transcription', label: 'Transcribe (LiteLLM/cloud Whisper)', description: 'Plain transcript via any LiteLLM-compatible Whisper endpoint (OpenAI, Azure, ...).' },
            { id: 'speech_to_text_asset', label: 'Transcribe (Google Cloud Speech)', description: 'Plain transcript via Cloud Speech-to-Text v2 — good for long files, non-English, or noisy audio.' },
          ]}
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes) => {
            setPendingConfig({ componentType, initialAttributes });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'sql_transform' && (
        <TransformSourcePicker
          onPickExistingAsset={(assetKey) => {
            setTransformAssetKey(assetKey);
            setOpenBuilder(null);
          }}
          onPickRawSource={() => setOpenBuilder('sql_transform_connect')}
          onClose={() => setOpenBuilder(null)}
        />
      )}

      {openBuilder === 'sql_transform_connect' && (
        <SqlTransformConfigStep
          onConnected={(assetKey) => {
            setTransformAssetKey(assetKey);
            setOpenBuilder(null);
          }}
          onClose={() => setOpenBuilder(null)}
        />
      )}

      {/* Real Transform UI (ops left, live preview right, recipe of steps)
          -- reused as-is, same component the graph's own Transform button
          opens, whether the asset was already here or was just connected
          above. onTransformerCreated only has loadProject to sync into
          (no direct graph-node splice like GraphEditor's own mount has),
          which is a full reload rather than a surgical patch, but correct. */}
      {transformAssetKey && currentProject && (
        <DataPreviewModal
          isOpen
          onClose={() => setTransformAssetKey(null)}
          projectId={currentProject.id}
          assetKey={transformAssetKey}
          assetName={transformAssetKey}
          initialMode="transform"
          onTransformerCreated={() => {
            loadProject(currentProject.id);
          }}
          onHandoffToAutoML={(newAssetKey) => {
            setTransformAssetKey(null);
            setPendingConfig({ componentType: 'automl_asset', initialAttributes: { upstream_asset_key: newAssetKey } });
          }}
          onHandoffToJoin={(newAssetKey) => {
            setTransformAssetKey(null);
            setJoinPrefillLeftAssetKey(newAssetKey);
            setOpenBuilder('join');
          }}
        />
      )}

      {openBuilder === 'join' && (
        <JoinConfigStep
          initialLeftAssetKey={joinPrefillLeftAssetKey}
          onDone={() => {
            setOpenBuilder(null);
            setJoinPrefillLeftAssetKey(undefined);
          }}
          onClose={() => {
            setOpenBuilder(null);
            setJoinPrefillLeftAssetKey(undefined);
          }}
        />
      )}

      {pendingConfig && (
        extractComponentId(pendingConfig.componentType) === 'structured_document_extractor' ? (
          <DocumentExtractorConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            sourcePath={pendingConfig.sourcePath}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'ocr_extractor' ? (
          <OcrExtractorConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : ['text_classifier', 'zero_shot_classifier', 'image_classifier'].includes(extractComponentId(pendingConfig.componentType)) ? (
          <ClassifierConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'video_scene_summarizer' ? (
          <VideoSceneConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'video_frame_extract_asset' ? (
          <VideoFrameExtractConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'video_audio_extract_asset' ? (
          <VideoAudioExtractConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'video_metadata_extractor' ? (
          <VideoMetadataConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'audio_diarized_transcriber' ? (
          <AudioDiarizedConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'audio_transcriber' ? (
          <AudioTranscriberConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'mlflow_model_inference' ? (
          <MlflowInferenceConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'automl_asset' ? (
          <AutoMLConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'llm_judge' ? (
          <LlmJudgeConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'context_engineering_pipeline' ? (
          <ContextEngineeringConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : (extractComponentId(pendingConfig.componentType) === 'rag_pipeline' || /rag_?pipeline/i.test(pendingConfig.componentType)) ? (
          <RagQueryConfigStep
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes || {}}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : (
          <ConfigHandoff
            componentType={pendingConfig.componentType}
            initialAttributes={pendingConfig.initialAttributes}
            onDone={() => setPendingConfig(null)}
          />
        )
      )}
    </div>
  );
}

// Thin wrapper so DocumentExtractionWizard's picked component opens the
// SAME ComponentConfigModal every other install path uses, without this
// hub needing App.tsx's editingComponent/addingComponentType wiring.
function ConfigHandoff({
  componentType,
  initialAttributes,
  onDone,
}: {
  componentType: string;
  initialAttributes?: Record<string, any>;
  onDone: () => void;
}) {
  return (
    <ComponentConfigModal
      component={null}
      componentType={componentType}
      initialAttributes={initialAttributes}
      onSave={onDone}
      onClose={onDone}
    />
  );
}
