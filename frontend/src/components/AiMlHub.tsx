import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Sparkles, FileText, BrainCircuit, Search, ShieldCheck, Film, Mic, Wand2, MessagesSquare, Share2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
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
import { KnowledgeGraphConfigStep } from './KnowledgeGraphConfigStep';
import { KnowledgeBaseHealth } from './KnowledgeBaseHealth';
import { SqlTransformConfigStep } from './SqlTransformConfigStep';
import { TransformSourcePicker } from './TransformSourcePicker';
import { JoinConfigStep } from './JoinConfigStep';
import { DataPreviewModal } from './DataPreviewModal';
import { ComponentConfigModal } from './ComponentConfigModal';
import { extractComponentId } from '@/lib/componentId';
import { API_BASE } from '@/services/api';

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
// Cards that open one component's guided form straight away, instead of a wizard. The form picks its own source and
// installs the component when it's added, so opening it is instant.
const FORM_CARDS: Record<string, string> = { rag: 'context_engineering_pipeline', rag_query: 'rag_pipeline', knowledge_graph: 'knowledge_graph_builder' };

const CARDS: HubCard[] = [
  {
    id: 'agents_pipelines',
    label: 'Agents',
    description: 'Have AI answer questions, sort messages, write or summarize. Start from a ready-made agent and change its steps, or describe what you want.',
    icon: Sparkles,
    count: 16,
    status: 'ready',
  },
  {
    id: 'document_extraction',
    label: 'Read documents',
    description: 'Pull the details you need out of invoices, receipts, contracts, resumes and scans.',
    icon: FileText,
    count: 24,
    status: 'ready',
  },
  {
    id: 'classic_ml',
    label: 'Sort, score or predict',
    description: 'Put rows into categories, score them, or learn from examples you already have. It asks what you have and suggests a way.',
    icon: BrainCircuit,
    count: 15,
    status: 'ready',
  },
  {
    id: 'rag',
    label: 'Build a Knowledge Base',
    description: 'Make your text searchable by meaning, so AI can answer from it (RAG). Combine as many sources as you want: support tickets, contracts, call transcripts.',
    icon: Search,
    count: 11,
    status: 'ready',
  },
  {
    id: 'rag_query',
    label: 'Ask a Knowledge Base',
    description: 'Answer a list of questions from a knowledge base you built. Pick it, point at the questions and choose a model.',
    icon: MessagesSquare,
    count: 1,
    status: 'ready',
  },
  {
    id: 'knowledge_graph',
    label: 'Build a Knowledge Graph',
    description: 'Find the people, companies and things your text mentions and how they connect. Saves to a file, Neo4j, FalkorDB or Postgres.',
    icon: Share2,
    count: 1,
    status: 'ready',
  },
  {
    id: 'video_scene',
    label: 'Video',
    description: 'Point at a folder of videos and get descriptions of the scenes, still pictures, the sound or the file details.',
    icon: Film,
    count: 10,
    status: 'ready',
  },
  {
    id: 'hitl',
    label: 'Human approval',
    description: 'Wait for a person to say yes, and keep a record of who approved what.',
    icon: ShieldCheck,
    count: 5,
    status: 'ready',
  },
  {
    id: 'audio',
    label: 'Audio & Speech',
    description: 'Turn recordings into text, with or without who is speaking. Point at a folder of audio files.',
    icon: Mic,
    count: 3,
    status: 'ready',
  },
  {
    id: 'sql_transform',
    label: 'Clean up or combine data',
    description: 'Filter, remove duplicates, add things up, tidy text or join two tables. The work happens inside your database.',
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
export function AiMlHub({ onOpenAgents }: { onOpenAgents: () => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const [openBuilder, setOpenBuilder] = useState<string | null>(null);
  const [pendingConfig, setPendingConfig] = useState<{ componentType: string; initialAttributes?: Record<string, any>; sourcePath?: string } | null>(null);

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
            Pick what you want AI to do. Each one asks a few questions and adds the steps for you.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {cards.map((card) => {
            const Icon = card.icon;
            const disabled = card.status === 'soon';
            return (
              <button
                key={card.id}
                onClick={() => !disabled && (card.id === 'agents_pipelines' ? onOpenAgents() : FORM_CARDS[card.id] ? setPendingConfig({ componentType: FORM_CARDS[card.id] }) : setOpenBuilder(card.id))}
                disabled={disabled}
                className={`text-left p-4 rounded-lg border flex items-start gap-3 transition-all ${
                  disabled
                    ? 'bg-gray-100 border-gray-200 opacity-60 cursor-not-allowed'
                    : 'bg-white border-gray-200 hover:border-blue-300 hover:shadow-sm'
                }`}
              >
                <div className={`w-9 h-9 rounded-md flex items-center justify-center flex-shrink-0 ${disabled ? 'bg-gray-200' : 'bg-violet-50 border border-violet-100'}`}>
                  <Icon className={`w-4.5 h-4.5 ${disabled ? 'text-gray-400' : 'text-violet-600'}`} />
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
          title="Video: where are your videos?"
          icon={Film}
          sourceHint="Choose the folder your videos are in, or a step that already lists them."
          pathPlaceholder="C:\Videos or s3://my-bucket/videos"
          targetOptions={[
            { id: 'video_scene_summarizer', label: 'Understand scenes', description: 'AI says what happens in each scene: a table of contents for the video.' },
            { id: 'video_frame_extract_asset', label: 'Take still pictures', description: 'Save still pictures from each video, every few seconds or a set number.' },
            { id: 'video_audio_extract_asset', label: 'Take out the sound', description: 'Save each video’s sound as its own file, ready to turn into text.' },
            { id: 'video_metadata_extractor', label: 'Get the file details', description: 'Length, size, format and so on.' },
          ]}
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes) => {
            setPendingConfig({ componentType, initialAttributes });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'hitl' && (
        <SingleComponentWizard
          title="Human approval: what needs a yes?"
          icon={ShieldCheck}
          sourceHint="Pick the step whose result a person should look at. What comes after waits for their answer."
          pathPlaceholder=""
          existingOnly
          nextTitle="Where do they say yes?"
          attributesFor={(id, source) => ({
            asset_name: `${source.split('/').pop()}_approved`,
            ...(id !== 'slack_approval_gate' && id !== 'teams_approval_gate' && { approval_dir: 'approvals' }),
          })}
          targetOptions={[
            { id: 'slack_approval_gate', label: 'In Slack', description: 'Posts the result to a channel and waits for a thumbs up from the people you name.' },
            { id: 'teams_approval_gate', label: 'In Microsoft Teams', description: 'Posts the result to a channel and waits for a reaction or a reply.' },
            { id: 'email_approval_gate', label: 'By email', description: 'Sends the result and waits for a reply that says yes or no.' },
            { id: 'multi_approver_gate', label: 'Several people must agree', description: 'Waits until enough of the people you name said yes. Their answers come from files another tool writes.' },
            { id: 'human_approval_gate', label: 'From another tool', description: 'Waits for a small file that says yes or no, written by any tool you use.' },
          ]}
          footer={<>Is it an agent’s work? Agents have their own approval step, and you say yes right here in Designer. <button type="button" onClick={() => { setOpenBuilder(null); onOpenAgents(); }} className="text-primary hover:underline">Open Agents</button></>}
          onClose={() => setOpenBuilder(null)}
          onOpenComponentConfig={(componentType, initialAttributes) => {
            setPendingConfig({ componentType, initialAttributes });
            setOpenBuilder(null);
          }}
        />
      )}

      {openBuilder === 'audio' && (
        <SingleComponentWizard
          title="Audio: where are your recordings?"
          icon={Mic}
          sourceHint="Choose the folder your recordings are in, or a step that already lists them (like the sound taken out of a video)."
          pathPlaceholder="C:\Recordings or s3://my-bucket/calls"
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
            onBuildGraph={(key) => setPendingConfig({ componentType: FORM_CARDS.knowledge_graph, initialAttributes: { upstream_asset_key: key } })}
            onDone={() => setPendingConfig(null)}
            onClose={() => setPendingConfig(null)}
          />
        ) : extractComponentId(pendingConfig.componentType) === 'knowledge_graph_builder' ? (
          <KnowledgeGraphConfigStep initialSource={pendingConfig.initialAttributes?.upstream_asset_key} onDone={() => setPendingConfig(null)} onClose={() => setPendingConfig(null)} />
        ) : extractComponentId(pendingConfig.componentType) === 'rag_pipeline' ? (
          <RagQueryConfigStep
            onBuildKnowledgeBase={() => setPendingConfig({ componentType: FORM_CARDS.rag })}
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
