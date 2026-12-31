import { useEffect, useState } from 'react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { FilePlus, Wand2, Loader2, FileSpreadsheet, Plug, ShoppingBag, ArrowRightLeft, FolderOpen, Network, TrendingUp, Sparkles, CalendarClock, Combine, Cloud, History, Clapperboard } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { useClaudeHere } from '@/hooks/useClaudeHere';
import { lastProject } from '@/lib/lastProject';
import { needsOf, PROJECT_STARTERS, VIDEO_TEMPLATES } from '@/lib/templates';
import { onAiProvidersChanged } from './SettingsDialog';
import { AiProgramButtons, WhichAi, turnOnProgram } from './AiProgramButtons';
import { bestProgram, setupText, signedOutProgram } from '@/lib/aiPrograms';
import { notify } from './Notifications';

/**
 * What a person sees with no project open. It used to say only "No project selected / Create or open a project to get
 * started" with no button, so a first-timer had to find the Project menu on their own. Each card names a goal in plain
 * words and starts the matching flow (ProjectManager listens for `designer:welcome`).
 */
export type WelcomeAction =
  | { action: 'new'; then?: { addData: string; pick?: string } }
  | { action: 'sample' }
  | { action: 'starter'; id: string }
  | { action: 'template'; id: string; name: string }
  | { action: 'open' } | { action: 'import' }
  | { action: 'continue'; id: string }
  | { action: 'ask'; text: string };

export function startWelcomeAction(detail: WelcomeAction) {
  window.dispatchEvent(new CustomEvent<WelcomeAction>('designer:welcome', { detail }));
}

const CARDS: { title: string; body: string; icon: typeof Network; detail: WelcomeAction }[] = [
  {
    title: 'Load a spreadsheet or CSV',
    body: 'Start with a file you already have, then clean it up, summarize it and refresh it on a schedule.',
    icon: FileSpreadsheet,
    detail: { action: 'new', then: { addData: 'csv', pick: 'file_ingestion' } },
  },
  {
    title: 'Pull data from an app',
    body: 'Salesforce, HubSpot, Shopify, Postgres and 300+ more. Pick one and fill in a short form.',
    icon: Plug,
    detail: { action: 'new', then: { addData: '' } },
  },
  {
    title: 'Explore a sample shop',
    body: 'A ready-made example with customers and orders. Nothing to set up, no accounts needed.',
    icon: ShoppingBag,
    detail: { action: 'sample' },
  },
];

const STARTER_ICONS: Record<string, typeof Network> = { daily_sales_summary: TrendingUp, clean_spreadsheet: Sparkles, weekly_report: CalendarClock, combine_files: Combine };

export function WelcomeScreen() {
  const claude = useClaudeHere();
  // Offer the last project only if it still exists (it may have been deleted since).
  const projects = useProjectStore((s) => s.projects);
  const last = lastProject();
  const resume = last && projects.some((p) => p.id === last.id) ? last : null;
  return (
    <div className="w-full max-w-3xl px-6 text-left">
      <div className="text-center mb-8">
        <Network className="w-12 h-12 mx-auto mb-3 text-indigo-500" />
        <h1 className="text-2xl font-semibold text-gray-900">What would you like to do?</h1>
        <p className="mt-2 text-sm text-gray-500">
          Describe a data pipeline or an AI agent, or build one by filling in forms. No code needed.
        </p>
      </div>
      <AskBox />
      {resume && (
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'continue', id: resume.id })}
          className="mb-4 flex w-full items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-left transition hover:border-indigo-300 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-400"
        >
          <span className="flex items-center gap-2 text-sm text-indigo-900">
            <History className="h-4 w-4" /> Continue with <span className="font-semibold">{resume.name}</span>
          </span>
          <span className="text-xs text-indigo-700">Pick up where you left off →</span>
        </button>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {CARDS.map(({ title, body, icon: Icon, detail }) => (
          <button
            key={title}
            type="button"
            onClick={() => startWelcomeAction(detail)}
            className="group flex flex-col items-start gap-2 rounded-xl border border-gray-200 bg-white p-4 text-left shadow-sm transition hover:border-indigo-300 hover:shadow-md focus:outline-none focus:ring-2 focus:ring-indigo-400"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 group-hover:bg-indigo-100">
              <Icon className="h-5 w-5" />
            </span>
            <span className="text-sm font-semibold text-gray-900">{title}</span>
            <span className="text-xs leading-relaxed text-gray-500">{body}</span>
          </button>
        ))}
      </div>
      <div className="mt-8">
        <h2 className="text-sm font-semibold text-gray-900">Or start from a ready-made project</h2>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-gray-500">
          <Cloud className="h-3.5 w-3.5" /> Comes with sample data and runs right away, on your computer or in Dagster+.
        </p>
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {PROJECT_STARTERS.map(({ id, title, body }) => { const Icon = STARTER_ICONS[id] ?? Sparkles; return (
            <button
              key={id}
              type="button"
              onClick={() => startWelcomeAction({ action: 'starter', id })}
              className="group flex flex-col items-start gap-1.5 rounded-lg border border-gray-200 bg-white p-3 text-left transition hover:border-indigo-300 hover:shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <Icon className="h-4 w-4 flex-shrink-0 text-indigo-500" /> {title}
              </span>
              <span className="text-xs leading-relaxed text-gray-500">{body}</span>
            </button>
          ); })}
        </div>
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
          {VIDEO_TEMPLATES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => startWelcomeAction({ action: 'template', id: t.id, name: t.id === 'shorts' ? 'Shorts' : 'Narrated video' })}
              className="group flex flex-col items-start gap-1.5 rounded-lg border border-gray-200 bg-white p-3 text-left transition hover:border-indigo-300 hover:shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <Clapperboard className="h-4 w-4 flex-shrink-0 text-indigo-500" /> {t.title}
              </span>
              <span className="text-xs leading-relaxed text-gray-500">{t.description}</span>
              <span className="text-xs text-gray-500">Needs: {needsOf(t, claude.ready)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'new' })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 hover:border-indigo-300 hover:text-gray-900"
        >
          <FilePlus className="h-4 w-4" /> Start with a blank project
        </button>
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'open' })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 hover:border-indigo-300 hover:text-gray-900"
        >
          <FolderOpen className="h-4 w-4" /> Open an existing project
        </button>
        <button
          type="button"
          onClick={() => startWelcomeAction({ action: 'import' })}
          title="From Airflow, Data Factory, SSIS and others, or a scheduled task from Claude, ChatGPT, Gemini or Mistral Vibe"
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 hover:border-indigo-300 hover:text-gray-900"
        >
          <ArrowRightLeft className="h-4 w-4" /> Import from another tool
        </button>
      </div>
    </div>
  );
}

// "Load a spreadsheet" creates a project first, then opens Add data with a search filled in. The canvas that owns the
// Add data dialog may mount after the project is created, so the request waits here until it is taken.
interface AddDataRequest { query: string; /** The source to set up right away, when the person already said what they have. */ pick?: string }
let pendingAddData: AddDataRequest | null = null;

export function requestAddData(query: string, pick?: string) {
  pendingAddData = { query, pick };
  window.dispatchEvent(new Event('designer:open-add-data'));
}

export function takePendingAddData(): AddDataRequest | null {
  const q = pendingAddData;
  pendingAddData = null;
  return q;
}

// "Describe what you want": AI builds it. Always here; with no AI set up, the button is the way to set one up instead.
const ASK_EXAMPLES = [
  'Load a CSV of orders, total revenue by month, refresh every morning',
  'Every morning, read new customer reviews and draft replies for me to approve',
  'Pull my Shopify orders and save them to a spreadsheet each week',
  'Remove duplicate rows from a contacts file and fix the capitals',
];

function AskBox() {
  // null: not known. Then the box works as if AI is set up, since a request that can't run says why.
  const [ai, setAi] = useState<AiProvidersStatus | null>(null);
  const [text, setText] = useState('');
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const look = () => { aiApi.providers().then((p) => { if (alive) setAi(p); }).catch(() => { if (alive) again = setTimeout(look, 5000); }); };
    look();
    const stop = onAiProvidersChanged(look);
    return () => { alive = false; clearTimeout(again); stop(); };
  }, []);
  // Nothing is on yet, but a program on this computer can be: it is named under the box, and building turns it on.
  const best = ai && !ai.any_available && !signedOutProgram(ai) ? bestProgram(ai) : undefined;
  const off = !!ai && !ai.any_available && !best;
  const go = async () => {
    const t = text.trim();
    if (!t || starting || off) return;
    setStarting(true);
    if (best) {
      try {
        const next = await turnOnProgram(best);
        setAi(next);
        if (!next.any_available) { setStarting(false); return; } // its sign-in is missing, which the box now says
      } catch (e) {
        setStarting(false);
        notify.problem(e, { title: `${best.name} couldn’t be turned on` });
        return;
      }
    }
    startWelcomeAction({ action: 'ask', text: t });
    // ProjectManager takes it from here; if creating the project fails it says so, and the box comes back.
    setTimeout(() => setStarting(false), 4000);
  };
  return (
    <div className="mb-6 rounded-xl border border-indigo-200 bg-white p-3 shadow-sm focus-within:border-indigo-400">
      <label htmlFor="welcome-ask" className="flex items-center gap-1.5 text-sm font-medium text-gray-900">
        <Wand2 className="h-4 w-4 text-indigo-500" /> Describe what you want, and AI will build it
      </label>
      <textarea
        id="welcome-ask"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void go(); } }}
        rows={2}
        maxLength={4000}
        placeholder={`For example: ${ASK_EXAMPLES[0]}`}
        className="mt-2 w-full resize-none rounded-md border-0 bg-transparent p-0 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-0"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {ASK_EXAMPLES.slice(1).map((ex) => (
          <button key={ex} type="button" onClick={() => setText(ex)} className="rounded-full border border-gray-200 px-2.5 py-0.5 text-xs text-gray-600 hover:border-indigo-300 hover:text-indigo-700">
            {ex}
          </button>
        ))}
        {!off && (
          <button
            type="button"
            onClick={() => void go()}
            disabled={!text.trim() || starting}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
            {starting ? 'Starting…' : 'Build it'}
          </button>
        )}
      </div>
      {off ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 text-xs text-gray-600">
          <span className="mr-auto">{setupText(ai).text}</span>
          <AiProgramButtons ai={ai} onChange={setAi} />
        </div>
      ) : (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-gray-500">
          <span>This makes a new project. You’ll see the plan and approve it before anything is added.</span>
          {ai && <WhichAi ai={ai} onChange={setAi} />}
        </div>
      )}
    </div>
  );
}

// The project the request needs is created first; the AI bar mounts after it and takes the request from here.
let pendingGenieAsk: string | null = null;
export const GENIE_ASK_EVENT = 'designer:genie-ask';

export function requestGenieAsk(text: string) {
  pendingGenieAsk = text;
  window.dispatchEvent(new Event(GENIE_ASK_EVENT));
}

export function takePendingGenieAsk(): string | null {
  const t = pendingGenieAsk;
  pendingGenieAsk = null;
  return t;
}

/** A short project name from what someone asked for: the first few meaningful words, title-cased, made unique. */
export function projectNameFromAsk(text: string, taken: string[]): string {
  const STOP = new Set(['a', 'an', 'the', 'my', 'me', 'i', 'to', 'of', 'and', 'from', 'for', 'in', 'on', 'it', 'them', 'please', 'want', 'would', 'like', 'can', 'you']);
  // What it is about, not when it runs or what is done to it: "Every morning, read new customer reviews and …" is Customer Reviews.
  const HOW = new Set(['every', 'each', 'daily', 'weekly', 'monthly', 'hourly', 'morning', 'evening', 'night', 'day', 'week', 'month', 'hour', 'weekday', 'at', 'read', 'load', 'pull', 'get', 'take', 'fetch', 'import', 'save', 'build', 'make', 'create', 'new', 'all', 'then', 'into', 'with', 'that', 'which', 'so', 'need', 'agent', 'pipeline']);
  const wordsOf = (t: string) => t.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w && !STOP.has(w.toLowerCase()));
  const all = wordsOf(text);
  const about = text.split(/[,.;:!?\n]|\b(?:and|then)\b/i).map((part) => wordsOf(part).filter((w) => !HOW.has(w.toLowerCase()) && !/^\d+$/.test(w))).find((part) => part.length > 1);
  const keep = (about ?? all).slice(0, 4);
  const base = keep.map((w) => (/^[A-Z]{2,5}$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ').slice(0, 40).trim() || 'AI project';
  return unusedName(base, taken);
}

/** `base`, or "base 2" and so on when there is a project with that name. */
export function unusedName(base: string, taken: string[]): string {
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  if (!lower.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!lower.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}
