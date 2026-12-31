/** Templates: whole pipelines to start from. The video ones are filled in on the Templates page and added in one go. */
import type { ModelChoice } from '@/components/KnowledgeFields';
import { withModel } from './agentFlow';
import { accountOf, type Components } from './aiAccount';
import { asksClaudeCode, CLAUDE_MODEL_SINCE } from './claudeCodeModel';
import type { BatchInstallItem } from './installViaCli';
import { modelName } from './knowledgeStores';
import { AGENT_TEMPLATES, type AgentStarter } from './agentStarters';
import { claudeCan, PIPELINE_TEMPLATES, type PipelineTemplate } from './pipelineTemplates';

export { accountOf, openAiKeyOf } from './aiAccount';

export const TEMPLATE_CATEGORIES = ['News and research', 'Documents and web pages', 'Messages and support', 'Customers', 'Sales and marketing', 'Predictions and trends', 'Teams and planning', 'Tables and reports', 'Copy and sync data', 'Pictures', 'Video and audio'] as const;

export interface Template {
  id: string;
  title: string;
  description: string;
  category: string;
  /** The form and steps of a "pipeline". */
  pipeline?: PipelineTemplate;
  /** pipeline: a form the component library describes. build: filled in and added here. clean: worked on with the rows in view. agent: opens in the agent editor. */
  kind: 'pipeline' | 'build' | 'clean' | 'agent';
  /** What happens, in order. */
  steps?: string[];
  /** What the person has to have. */
  needs: string;
  /** Other words people look for it by. */
  words?: string;
}

/** Whole small projects for when there is none yet. Ids match backend/app/services/starter_templates_service.py. Each reads its sample data from a public URL, so it runs here and deploys to Dagster+ as is. */
export const PROJECT_STARTERS = [
  { id: 'daily_sales_summary', title: 'Daily sales summary', body: 'Orders, units and revenue per day, refreshed every morning.' },
  { id: 'clean_spreadsheet', title: 'Clean up a spreadsheet', body: 'Trim spaces, fix capitals, remove duplicates and blank rows.' },
  { id: 'weekly_report', title: 'Weekly report from a Google Sheet or URL', body: 'Totals for each week from any CSV link, rebuilt every Monday.' },
  { id: 'combine_files', title: 'Combine two files', body: 'Match orders to customers and get one combined table.' },
];

export const VIDEO_TEMPLATES: Template[] = [
  {
    id: 'shorts', kind: 'build', category: 'Video and audio', title: 'Make shorts from a video',
    description: 'AI finds the best moments of a long video. Each one is cut out, shaped for a phone and captioned.',
    steps: ['Your videos', 'What is said', 'Best moments', 'Shorts'], needs: 'An AI key, from any provider',
    words: 'youtube tiktok instagram reels clips captions subtitles podcast webinar crop cut',
  },
  {
    id: 'narrated', kind: 'build', category: 'Video and audio', title: 'Make a narrated video from text',
    description: 'AI writes a script from your text or a table, makes the footage and the voice, and joins them with captions.',
    steps: ['Script', 'Scenes', 'Footage', 'Voice', 'Video'], needs: 'A Google Gemini key and an OpenAI key',
    words: 'youtube tiktok instagram reels shorts generate veo voiceover news releases announcement weekly update',
  },
];

export const CLEAN_UP: Template = {
  id: 'clean_up', kind: 'clean', category: 'Tables and reports', title: 'Clean up or combine tables',
  description: 'Filter, remove duplicates, add things up, tidy text or join two tables, and see the rows change as you go.',
  steps: ['A table', 'Your changes', 'A clean table'], needs: 'A table in this project or in a database',
  words: 'transform sql join merge dedupe filter group sum trim',
};

/** What it needs. On a computer where Claude Code is signed in, that does the AI steps of nearly all of them, so no AI key. */
export function needsOf(t: Template, claude: boolean): string {
  const rest = /^An AI key(?:, from any provider)?(?: and (.+))?$/.exec(t.needs);
  if (!claude || !rest || (t.pipeline && !claudeCan(t.pipeline))) return t.needs;
  return rest[1] ? rest[1][0].toUpperCase() + rest[1].slice(1) : 'Nothing else: Claude Code does it';
}

const OTHER = 'More';

export const templatesWith = (agents: AgentStarter[], pipelines: PipelineTemplate[] = PIPELINE_TEMPLATES): Template[] => [
  ...pipelines.map((p): Template => ({ id: p.id, kind: 'pipeline', category: p.category, title: p.title, description: p.description, needs: p.needs, words: p.words, steps: p.shows, pipeline: p })),
  CLEAN_UP,
  ...VIDEO_TEMPLATES,
  ...agents.map((s): Template => ({ id: s.id, kind: 'agent', category: s.category || OTHER, title: s.title, description: s.description, needs: s.needs || 'An AI key', words: `ai agent ${s.words ?? ''}` })),
];
export const TEMPLATES = templatesWith(AGENT_TEMPLATES);

/** The kinds there are, the ones the library added last. */
export const categoriesOf = (all: Template[]): string[] => [...new Set([...TEMPLATE_CATEGORIES, ...all.map((t) => t.category).sort((a, b) => Number(a === OTHER) - Number(b === OTHER))])];

const FILLER = new Set('a an and at can do every for from how i in into is it me my of on or our please so that the to want when with you your'.split(' '));

/** Every word that says something has to be somewhere in it. */
export function findTemplates(query: string, category: string | null, all = TEMPLATES): Template[] {
  const typed = query.toLowerCase().split(/[\s,.?!]+/).filter(Boolean);
  const telling = typed.filter((w) => !FILLER.has(w));
  const words = telling.length ? telling : typed;
  return all.filter((t) => {
    const text = [t.title, t.description, t.category, t.needs, t.words, ...(t.steps ?? [])].join(' ').toLowerCase();
    return (!category || t.category === category) && words.every((w) => text.includes(w));
  });
}

export const SHAPES = [
  { value: '9:16', label: 'Tall, for Shorts, Reels and TikTok' },
  { value: '4:5', label: 'Slightly tall, for a feed' },
  { value: '1:1', label: 'Square' },
  { value: '16:9', label: 'Wide' },
] as const;
export const VIDEO_TYPES = ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'];
export const LENGTHS = [[10, 30], [15, 60], [30, 90], [60, 180]] as const;

/** The videos in a folder, whichever way their ending is written: phones and cameras use .MP4 and .MOV. */
export const videosIn = (folder: string, type: string) =>
  `${folder.trim().replace(/[\\/]+$/, '')}/*.${[...type].map((c) => (/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}]` : c)).join('')}`;

export interface ShortsForm {
  from: 'file' | 'folder';
  path: string;
  type: string;
  lookingFor: string;
  count: number;
  /** Index in LENGTHS. */
  length: number;
  shape: string;
  fit: 'fill' | 'whole';
  captions: boolean;
  title: boolean;
  outputDir: string;
  model: ModelChoice;
  /** Who writes down what is said. */
  listener: Listener;
  speechKey: string;
}

/** What can write down what is said, and when. Claude isn't here: it reads and writes, but takes no sound. */
export const LISTENERS = {
  local: { label: 'This computer', note: 'Free, needs no key, and your video stays here. The first time it downloads about 1 GB, and a long video takes a while.' },
  openai: { label: 'OpenAI', note: 'Fast. Costs about 40 cents for an hour of video.', model: 'whisper-1', key: 'OPENAI_API_KEY' },
  groq: { label: 'Groq', note: 'Fast. Uses your Groq key.', model: 'groq/whisper-large-v3-turbo', key: 'GROQ_API_KEY' },
  mistral: { label: 'Mistral', note: 'Uses your Mistral key. Captions follow sentences instead of single words.', model: 'mistral/voxtral-mini-latest', key: 'MISTRAL_API_KEY' },
} as const;
export type Listener = keyof typeof LISTENERS;
/** The release from which the transcript step can use Mistral. */
export const MISTRAL_SINCE = '0.10.305';
/** The chosen AI when it can listen too, so one key is enough; else this computer. */
export const listenerFor = (m: ModelChoice): Listener => (m.provider === 'openai' || m.provider === 'groq' ? m.provider : 'local');

export function shortsProblem(f: ShortsForm): string | null {
  if (!f.path.trim()) return f.from === 'file' ? 'Choose a video.' : 'Choose a folder.';
  if (!f.outputDir.trim()) return 'Say where to save the shorts.';
  if (!f.model.model.trim()) return 'Choose an AI model.';
  return f.listener === 'local' || f.speechKey ? null : `Add a key for ${LISTENERS[f.listener].label}, to write down what is said.`;
}

/** A step that asks Claude Code needs the library that can. */
const sinceClaude = (items: BatchInstallItem[]) => items.map((i) => (asksClaudeCode(i.attributes) ? { ...i, needs_version: CLAUDE_MODEL_SINCE } : i));

export function buildShorts(f: ShortsForm, name: string, components: Components): BatchInstallItem[] {
  const [shortest, longest] = LENGTHS[f.length];
  const step = (component_id: string, end: string, attributes: Record<string, any>): BatchInstallItem => ({ component_id, instance_name: `${name}_${end}`, attributes: { asset_name: `${name}_${end}`, group_name: name, ...attributes } });
  const heard = { upstream_asset_key: `${name}_videos`, audio_path_column: 'local_path', segments_column: 'segments', description: 'What is said in each video, and when.' };
  return sinceClaude([
    step('file_lister', 'videos', { path: f.from === 'file' ? f.path.trim() : videosIn(f.path, f.type), description: 'The videos to make shorts from.' }),
    f.listener === 'local'
      ? step('audio_transcriber', 'transcript', heard)
      : step('litellm_audio_transcription', 'transcript', { ...heard, model: LISTENERS[f.listener].model, api_key_env_var: f.speechKey }),
    step('video_moment_picker', 'moments', {
      upstream_asset_key: `${name}_transcript`, segments_column: 'segments', ...(f.lookingFor.trim() ? { looking_for: f.lookingFor.trim() } : {}),
      moments_per_video: f.count, shortest_seconds: shortest, longest_seconds: longest, model: modelName(f.model.provider, f.model.model.trim()), ...accountOf(components, f.model),
      description: 'The parts that work as a short, picked by AI.',
    }),
    step('video_clip_maker', 'clips', {
      upstream_asset_key: `${name}_moments`, video_column: 'local_path', shape: f.shape, fit: f.fit, captions: f.captions, title_seconds: f.title ? 3 : 0, output_dir: f.outputDir.trim(),
      description: 'The finished shorts.',
    }),
  ]);
}

export interface NarratedForm {
  from: 'text' | 'step';
  text: string;
  /** The table or file to read, when `from` is step. */
  step: string;
  style: string;
  scenes: number;
  shape: string;
  voice: string;
  outputDir: string;
  model: ModelChoice;
  footageKey: string;
  speechKey: string;
}

export const VOICES = ['nova', 'alloy', 'echo', 'fable', 'onyx', 'shimmer'];
/** The Gemini key opens this one; Veo needs access of its own. */
const FOOTAGE_MODEL = 'gemini-omni-1.2-flash';
export const SCENE_SECONDS = 8;

export function narratedProblem(f: NarratedForm): string | null {
  if (f.from === 'text' ? !f.text.trim() : !f.step) return f.from === 'text' ? 'Write what the video is about.' : 'Choose what to read.';
  if (!f.outputDir.trim()) return 'Say where to save the video.';
  if (!f.model.model.trim()) return 'Choose an AI model.';
  if (!f.footageKey) return 'Add a Google Gemini key, to make the footage.';
  return f.speechKey ? null : 'Add an OpenAI key, for the voice.';
}

const scriptPrompt = (f: NarratedForm) => `Write the script of a ${f.scenes * SCENE_SECONDS}-second video from the text below. Use only what the text says.
${f.style.trim() ? `How it should be: ${f.style.trim()}\n` : ''}Write EXACTLY ${f.scenes} scenes. Return ONLY a JSON array of ${f.scenes} objects with keys:
  scene (1-${f.scenes}),
  prompt (what a video model should film: one shot, no text on screen, no logos, no real people),
  narration (one spoken sentence, 20 words at most),
  caption (8 words at most).

Text:
{text}`;

export function buildNarrated(f: NarratedForm, name: string): BatchInstallItem[] {
  const step = (component_id: string, end: string, attributes: Record<string, any>): BatchInstallItem => ({ component_id, instance_name: `${name}_${end}`, attributes: { asset_name: `${name}_${end}`, group_name: name, ...attributes } });
  const { llm_resource_key, ...script } = withModel({ steps: [{ id: 'script', op: 'llm_call', model: '', source: 'source', max_tokens: 4000, prompt_template: scriptPrompt(f) }] }, f.model);
  const folder = f.outputDir.trim().replace(/[\\/]+$/, '');
  return sinceClaude([
    { component_id: 'agentic_pipeline', instance_name: `${name}_script`, attributes: {
      asset_name_prefix: name, group_name: name, ...script, ...(llm_resource_key ? { llm_resource_key } : {}),
      source: f.from === 'text' ? { kind: 'literal', text: f.text.trim() } : { kind: 'upstream_asset', upstream_asset_key: f.step }, outputs: { assets: ['script'] },
    } },
    step('agent_result_to_dataframe', 'scenes', { upstream_asset_key: `${name}_script`, mode: 'extract', add_run_columns: false, description: 'The script, one row for each scene.' }),
    step('veo_video_generation', 'footage', {
      upstream_asset_key: `${name}_scenes`, prompt_column: 'prompt', video_model: FOOTAGE_MODEL, backend: 'gemini_api', api_key_env_var: f.footageKey, aspect_ratio: f.shape, duration_seconds: SCENE_SECONDS,
      negative_prompt: 'text overlays, captions, logos, watermarks', output_dir: `${folder}/footage`, filename_template: 'scene_{index}.mp4', max_videos: f.scenes,
      // The file names are the same each time, so a new script has to get new footage.
      skip_existing: false, description: 'A clip for each scene. Each one is paid for.',
    }),
    step('litellm_text_to_speech', 'voice', {
      upstream_asset_key: `${name}_scenes`, model: 'openai/tts-1-hd', text_column: 'narration', voice: f.voice, api_key_env_var: f.speechKey, output_dir: `${folder}/voice`, output_filename_template: 'scene_{row_index}.mp3',
      description: 'Each scene read out loud.',
    }),
    step('video_compose', 'video', {
      upstream_asset_key: `${name}_footage`, audio_asset_key: `${name}_voice`, caption_column: 'caption', order_column: 'scene', aspect_ratio: f.shape, output_dir: folder, description: 'The finished video.',
    }),
  ]);
}

// A template chosen before there is a project: the project is made first, and the Templates page takes it from here.
let wanted: string | null = null;
export const TEMPLATE_EVENT = 'designer:template';
export function requestTemplate(id: string) {
  wanted = id;
  window.dispatchEvent(new Event(TEMPLATE_EVENT));
}
export function takeRequestedTemplate(): string | null {
  const id = wanted;
  wanted = null;
  return id;
}
