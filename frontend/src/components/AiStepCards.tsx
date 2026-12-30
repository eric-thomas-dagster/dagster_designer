import { useState } from 'react';
import { Sparkles, FileText, BrainCircuit, Search, ShieldCheck, Film, Mic, MessagesSquare, Share2, type LucideIcon } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { saveStepOfForm } from '@/lib/addStep';
import { approvalStep, settledFor } from '@/lib/approvalStep';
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
import { ComponentConfigModal } from './ComponentConfigModal';
import { extractComponentId } from '@/lib/componentId';
import { examplePath } from '@/lib/platform';

interface AiCard {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

// Cards that open one component's guided form straight away, instead of a wizard. The form picks its own source and
// installs the component when it's added, so opening it is instant.
const FORM_CARDS: Record<string, string> = { rag: 'context_engineering_pipeline', rag_query: 'rag_pipeline', knowledge_graph: 'knowledge_graph_builder' };

const CARDS: AiCard[] = [
  {
    id: 'document_extraction',
    label: 'Read documents',
    description: 'Pull the details you need out of invoices, receipts, contracts, resumes and scans.',
    icon: FileText,
  },
  {
    id: 'classic_ml',
    label: 'Sort, score or predict',
    description: 'Put rows into categories, score them, or learn from examples you already have. It asks what you have and suggests a way.',
    icon: BrainCircuit,
  },
  {
    id: 'rag',
    label: 'Build a knowledge base',
    description: 'Make your text searchable by meaning, so AI can answer from it (RAG). Combine as many sources as you want: support tickets, contracts, call transcripts.',
    icon: Search,
  },
  {
    id: 'rag_query',
    label: 'Ask a knowledge base',
    description: 'Answer a list of questions from a knowledge base you built. Pick it, point at the questions and choose a model.',
    icon: MessagesSquare,
  },
  {
    id: 'knowledge_graph',
    label: 'Build a knowledge graph',
    description: 'Find the people, companies and things your text mentions and how they connect. Saves to a file, Neo4j, FalkorDB or Postgres.',
    icon: Share2,
  },
  {
    id: 'video_scene',
    label: 'Video',
    description: 'Point at a folder of videos and get descriptions of the scenes, still pictures, the sound or the file details.',
    icon: Film,
  },
  {
    id: 'hitl',
    label: 'Human approval',
    description: 'Wait for a person to say yes, and keep a record of who approved what.',
    icon: ShieldCheck,
  },
  {
    id: 'audio',
    label: 'Audio and speech',
    description: 'Turn recordings into text, with or without who is speaking. Point at a folder of audio files.',
    icon: Mic,
  },
];

/** One AI step at a time, each with its own short form. Sits above the templates, which are whole pipelines. */
export function AiStepCards({ query, onOpenAgents }: { query: string; onOpenAgents: () => void }) {
  const { currentProject } = useProjectStore();
  const [openBuilder, setOpenBuilder] = useState<string | null>(null);
  const [pendingConfig, setPendingConfig] = useState<{ componentType: string; initialAttributes?: Record<string, any>; sourcePath?: string } | null>(null);

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const cards = CARDS.filter((c) => words.every((w) => `${c.label} ${c.description}`.toLowerCase().includes(w)));
  if (!currentProject) return null;

  return (
    <>
      {cards.length > 0 && (
        <section aria-label="Add one AI step">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Sparkles className="h-4 w-4 text-gray-500" aria-hidden /> Add one AI step</h3>
          <p className="mb-2 text-xs text-gray-500">Not a whole pipeline: each asks a few questions and adds its step to the map.</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {cards.map(({ id, label, description, icon: Icon }) => (
              <button key={id} type="button" title={description} onClick={() => (FORM_CARDS[id] ? setPendingConfig({ componentType: FORM_CARDS[id] }) : setOpenBuilder(id))}
                className="flex items-start gap-3 rounded-lg border border-gray-200 bg-white p-3 text-left hover:border-primary hover:shadow-sm">
                <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md border border-violet-100 bg-violet-50"><Icon className="h-4 w-4 text-violet-600" aria-hidden /></span>
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-gray-900">{label}</span>
                  <span className="line-clamp-2 text-xs text-gray-500">{description}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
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
          title="Video: where are your videos?"
          icon={Film}
          sourceHint="Choose the folder your videos are in, or a step that already lists them."
          pathPlaceholder={`${examplePath('Videos')} or s3://my-bucket/videos`}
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
          attributesFor={(id, source) => approvalStep(id, source, currentProject)}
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
          pathPlaceholder={`${examplePath('Recordings')} or s3://my-bucket/calls`}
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
    </>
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
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  return (
    <ComponentConfigModal
      component={null}
      componentType={componentType}
      initialAttributes={initialAttributes}
      settled={settledFor(initialAttributes)}
      onSave={(component) => saveStepOfForm(projectId, component, onDone)}
      onClose={onDone}
    />
  );
}
