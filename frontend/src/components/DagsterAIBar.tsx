import { takeAskAi } from '@/lib/askAi';
import { takePendingGenieAsk, GENIE_ASK_EVENT } from './WelcomeScreen';
import { useState, useRef, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { readPlanStream } from '@/lib/planStream';
import { PlanNotes } from './PlanNotes';
import { PlanSteps } from './PlanSteps';
import { ProjectNotesDialog } from './ProjectNotesDialog';
import { Sparkles, ArrowUp, Loader2, ChevronDown, X, Check, BookOpen } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { notify, confirmDialog } from './Notifications';
import { answerIn } from '@/lib/planAnswer';
import { API_BASE, aiApi, aiFixApi, type AiProvidersStatus } from '@/services/api';
import { AiFixPanel } from './AiFixPanel';
import { DetectedLocalModel } from './DetectedLocalModel';
import { openSettings, onAiProvidersChanged } from './SettingsDialog';
import { applyGeniePicks, resolveComponentIdFromCurrentProject } from '@/lib/applyGeniePicks';
import { AiProgramButtons } from './AiProgramButtons';
import { availableModels as filterModels } from '@/lib/aiModels';
import { isProgramModel, programName, programsOf, setupText, signedOutProgram } from '@/lib/aiPrograms';
import { CloseOnEsc } from './CloseOnEsc';
import { PathPickerButton } from './PathPickerButton';
import { useAiBarState } from '@/lib/aiBarState';
import { fillIn, openFile, sayUnfinished } from '@/lib/unfinished';

interface AIPick {
  component_type: string;
  asset_name: string;
  upstream_asset_names: string[];
  config: Record<string, any>;
  reason: string;
  /** "add" (default, omitted on older cached plans) installs a new
   *  component. "edit" merges `config` into an existing instance's
   *  attributes. "remove" deletes an existing instance outright. */
  action?: 'add' | 'edit' | 'remove';
  /** The component's human name ("CSV File Reader"); missing from an older backend. */
  display_name?: string;
}

interface AIPlanResponse {
  picks: AIPick[];
  task: string;
  model_used: string;
  tokens_prompt: number;
  tokens_completion: number;
  tokens_cached?: number;
  notes: string[];
  /** One or two plain sentences about the whole plan; missing from an older backend (PlanSteps then builds one). */
  summary?: string;
  /** Set when the request can't be planned without one answer (which column, which database, what "better" means). */
  clarifying_question?: { question: string; options?: string[] | null } | null;
}

// Ordered so that the FIRST entry the user can actually use (per API-key
// availability filter) becomes the default. Mini/haiku tiers are still
// available but pushed down — dogfooding showed they systematically
// hallucinate schema shapes for whole-pipeline components. Opus is
// separated out below Sonnet so users don't accidentally default into
// the highest-cost tier when Sonnet handles the planner just fine.
const MODEL_OPTIONS = [
  { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6 (recommended)' },
  { value: 'claude-opus-5-6', label: 'Claude Opus 5.6 (highest quality)' },
  { value: 'gpt-5.4-mini', label: 'GPT-5.4 mini (recommended)' },
  { value: 'gpt-5.5', label: 'GPT-5.5 (highest quality, slower)' },
  { value: 'gpt-5-mini', label: 'GPT-5 mini' },
  { value: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
  { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest)' },
  // Runs the person's own Claude Code install inside the project folder: slower (~1 min) but reads the real project.
  { value: 'claude-code', label: 'Claude Code (reads your project, ~1 min)' },
];

export function DagsterAIBar() {
  const { currentProject, loadProject } = useProjectStore();
  const queryClient = useQueryClient();
  const [task, setTask] = useState('');
  const [thinking, setThinking] = useState(false);
  // The same goes for a low one: with a step's rows open underneath, the bar would lie over the boxes.
  // In a narrow graph pane (side panels open on a small window) the full bar and its setup card get squeezed into a
  // one-word-per-line column: show an "Ask AI" pill there instead, which opens the bar centred over the window.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [openWhenNarrow, setOpenWhenNarrow] = useState(false);
  useEffect(() => {
    const host = rootRef.current?.parentElement;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setNarrow(host.clientWidth < 520 || host.clientHeight < 520));
    ro.observe(host);
    return () => ro.disconnect();
  }, []);
  // Claude Code narrates what it's doing; shown in place of the prompt while it works.
  const [progress, setProgress] = useState<string | null>(null);
  // A failed run stays on screen (a toast vanishes before you can read it, which looked like the AI just quitting).
  const [runError, setRunError] = useState<{ message: string; lastStep: string | null } | null>(null);
  const lastProgress = useRef<string | null>(null);
  const [showNotes, setShowNotes] = useState(false);
  const [noteCount, setNoteCount] = useState(0);
  useEffect(() => {
    if (!currentProject) return;
    let cancelled = false;
    aiApi.projectNotes(currentProject.id).then((n) => { if (!cancelled) setNoteCount(n.length); }).catch(() => {});
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.projectId === currentProject.id) setNoteCount(d.count);
    };
    window.addEventListener('designer-ai-notes-changed', onChanged);
    return () => { cancelled = true; window.removeEventListener('designer-ai-notes-changed', onChanged); };
  }, [currentProject?.id]);
  const [applying, setApplying] = useState(false);
  const [applyStatus, setApplyStatus] = useState('');
  const [plan, setPlan] = useState<AIPlanResponse | null>(null);
  const [refinement, setRefinement] = useState('');
  // When Dagster AI can't do the task from the component catalog (no plan, or its change was undone because the project
  // stopped loading) and the user has Claude Code + dagster-expert, offer to hand the same task to it.
  const [claudeOffer, setClaudeOffer] = useState<{ task: string; context: string } | null>(null);
  const offerClaude = async (offerTask: string, context: string) => {
    if (!offerTask) return;
    const st = await aiFixApi.status().catch(() => null);
    if (st?.can_run) setClaudeOffer({ task: offerTask, context });
  };
  // Real conversation history (see genie_service.py's `history` param +
  // AgentPipelineBuilder.tsx's identical mechanism) -- scoped to ONE
  // continuous refine-the-same-plan sequence, not accumulated forever.
  // This bar is a persistent fixture on the graph canvas used for many
  // separate, unrelated asks over a session (schedule this, then later,
  // unrelated, fix that filter) -- unlike the Agent Builder's own
  // conversation (a dedicated modal with a clean open/close lifetime),
  // blindly accumulating history across EVERY submit here would drag
  // stale context from a finished, unrelated task into a brand new one.
  // Reset to [] on every non-refinement submit (a genuinely new task);
  // built up turn by turn only while isRefinement is true.
  const [history, setHistory] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [showModelMenu, setShowModelMenu] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // Cmd/Ctrl+J (see lib/shortcuts.ts) jumps here, and so does the search box, with what was typed there.
  useEffect(() => {
    const focus = () => { const asked = takeAskAi(); if (asked) setTask(asked); inputRef.current?.focus(); };
    window.addEventListener('designer:focus-ai', focus);
    // The guided tour types a sample request here, letter by letter, without submitting it.
    let typer: number | undefined;
    const typeIn = (e: Event) => {
      const text = String((e as CustomEvent).detail ?? '');
      window.clearInterval(typer);
      let n = 0;
      setTask('');
      typer = window.setInterval(() => {
        n += 1;
        setTask(text.slice(0, n));
        if (n >= text.length) window.clearInterval(typer);
      }, 38);
    };
    window.addEventListener('designer:tour-type', typeIn);
    return () => {
      window.removeEventListener('designer:focus-ai', focus);
      window.removeEventListener('designer:tour-type', typeIn);
      window.clearInterval(typer);
    };
  }, []);

  // Which LLM providers have API keys? Filter the model dropdown and show
  // setup guidance rather than letting the user pick a model that'll 400.
  const [providers, setProviders] = useState<AiProvidersStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      aiApi.providers()
        .then((d) => { if (!cancelled) setProviders(d); })
        .catch(() => { if (!cancelled) setProviders({ openai_available: false, anthropic_available: false, any_available: false, anthropic_workspace_id_configured: false, claude_code_installed: false, claude_code_version: null, claude_code_enabled: false }); });
    };
    load();
    // Refetch right after a key is saved/cleared in Settings so this banner
    // (and the model dropdown) update without needing a reload.
    const unsubscribe = onAiProvidersChanged(load);
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  const availableModels = useMemo(() => filterModels(MODEL_OPTIONS, providers), [providers]);
  const hasProgram = !!providers && programsOf(providers).some((p) => p.found);
  const [recheckingSignIn, setRecheckingSignIn] = useState(false);
  const recheckSignIn = async () => {
    setRecheckingSignIn(true);
    try {
      const next = await aiApi.providers(true);
      setProviders(next);
      const out = signedOutProgram(next);
      if (out) notify.warning(out.onlyFree ? `${out.name} still has only free models.` : `${out.name} still isn’t signed in.`);
    } catch {
      notify.error('Could not check the sign-in right now.');
    } finally {
      setRecheckingSignIn(false);
    }
  };

  const [model, setModel] = useState(MODEL_OPTIONS[0].value);
  const chosen = useRef(false);
  // Until the person picks one: the first that works, which is their own Claude sign-in when that's on.
  useEffect(() => {
    if (!providers || availableModels.length === 0) return;
    if (!chosen.current || !availableModels.find((m) => m.value === model)) {
      setModel(availableModels[0].value);
    }
  }, [providers, availableModels, model]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [task]);

  const submit = async (refineWith?: string, freshTask?: string) => {
    if (!currentProject) return;
    // freshTask: a request handed over from elsewhere (the welcome page), used before `task` state catches up.
    const taskText = (freshTask ?? task).trim();
    const isRefinement = !!refineWith;
    if (!isRefinement && !taskText) return;
    if (thinking) return;

    setThinking(true);
    setRunError(null);
    lastProgress.current = null;
    if (!isRefinement) setPlan(null);
    try {
      // Sent before the providers check came back, `model` is still the hard-coded default (Sonnet) even when there
      // is no Anthropic key, and the plan fails with "ANTHROPIC_API_KEY is not set". Wait for the check and use a
      // model that can actually answer (Claude Code, a local model, ...).
      let useModel = model;
      if (!providers) {
        try {
          const loaded = await aiApi.providers();
          setProviders(loaded);
          const usable = filterModels(MODEL_OPTIONS, loaded);
          if (usable.length > 0 && (!chosen.current || !usable.find((m) => m.value === useModel))) {
            useModel = usable[0].value;
            setModel(useModel);
          }
        } catch {
          // Keep the default; the backend's own error explains what's missing.
        }
      }
      const existing = currentProject.graph.nodes
        .filter((n) => n.type === 'asset' || n.data?.asset_key)
        .map((n) => ({
          name: n.data?.asset_key || n.data?.label || n.id,
          component_type: n.data?.component_type,
          // Not sent to the model (kept out of the prompt payload build
          // below only in spirit — it's harmless context either way),
          // but apply() needs this to resolve an edit/remove pick's
          // asset_name back to a real component instance to act on.
          component_id: n.data?.component_id || n.id,
          // Lets the backend's value-type compatibility check reason
          // about an EXISTING asset as a pick's upstream, not just other
          // picks in the same plan — io_output_type when a community
          // component declared one, kinds so dbt/warehouse-backed assets
          // (which bridge to a DataFrame via I/O manager at load time,
          // even though they have no io_output_type of their own) can be
          // recognized as such instead of silently skipped.
          io_output_type: n.data?.io_output_type,
          kinds: n.data?.kinds,
        }));

      // See the `history` state declaration above for why this resets on
      // a fresh task instead of accumulating across every submit.
      const thisTurnHistory = isRefinement && plan
        ? [...history, { role: 'user' as const, content: refineWith! }]
        : [{ role: 'user' as const, content: taskText }];

      const body: Record<string, any> = {
        task: taskText,
        existing_assets: existing,
        // So "every morning at 7" is scheduled at 7:00 here, not UTC.
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        model: useModel,
        project_id: currentProject.id,
        history: thisTurnHistory,
      };

      const streaming = isProgramModel(useModel);
      if (streaming) setProgress(`Starting ${programName(useModel)}…`);
      const res = await fetch(`${API_BASE}/ai/${streaming ? 'plan-stream' : 'plan'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: 'Unknown error' }));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      const data: AIPlanResponse = streaming
        ? await readPlanStream<AIPlanResponse>(res, (t) => { lastProgress.current = t; setProgress(t); })
        : await res.json();
      setPlan(data);
      setHistory([...thisTurnHistory, { role: 'assistant', content: JSON.stringify(data) }]);
      if (isRefinement) setRefinement('');
      if (data.picks.length === 0 && !data.clarifying_question && !answerIn(data)) {
        if (data.notes.length === 0) {
          // Off-topic or unclear, with nothing to explain: say what it can do instead of a bare "could not".
          notify.info('Dagster AI builds data pipelines in this project. Try describing data to load, clean, combine, summarize, schedule or check.');
          setPlan(null);
        } else {
          // The notes say why (off-topic, no clear data task, nothing to change). Offering to hand the same request
          // to Claude Code only makes sense when a planner that knows the project wasn't the one that just answered.
          notify.info(data.notes.map((n) => n.replace(/^(Note|Assumption):\s*/, '')).join('\n'), { durationMs: 12000 });
          if (!isProgramModel(useModel)) void offerClaude(taskText, data.notes.join('\n'));
          setPlan(null);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notify.error(`Dagster AI failed: ${msg}`);
      setRunError({ message: msg, lastStep: lastProgress.current });
    } finally {
      setThinking(false);
      setProgress(null);
    }
  };

  // "Describe what you want" on the welcome page creates a project and hands the words over to run here.
  useEffect(() => {
    if (!currentProject) return;
    const take = () => {
      const text = takePendingGenieAsk();
      if (!text) return;
      setTask(text);
      if (narrow) setOpenWhenNarrow(true);
      void submit(undefined, text);
    };
    take();
    window.addEventListener(GENIE_ASK_EVENT, take);
    return () => window.removeEventListener(GENIE_ASK_EVENT, take);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.id]);

  const apply = async () => {
    if (!plan || !currentProject || applying) return;
    const toRemove = plan.picks.filter((p) => p.action === 'remove');
    if (toRemove.length > 0) {
      const ok = await confirmDialog(
        `This will permanently delete ${toRemove.length === 1 ? 'this component instance' : `these ${toRemove.length} component instances`} from the project: ${toRemove.map((p) => p.asset_name).join(', ')}.`,
        { title: toRemove.length === 1 ? 'Remove component?' : 'Remove components?', destructive: true },
      );
      if (!ok) return;
    }
    setApplying(true);
    setApplyStatus('Getting ready…');
    try {
      const { installed, failed, warnings, errors, rolledBack } = await applyGeniePicks(
        currentProject.id,
        plan.picks,
        resolveComponentIdFromCurrentProject,
        setApplyStatus,
      );

      // Refresh the palette + primitives lists so newly-installed community
      // components flip from dashed "available" to purple "installed" and any
      // new assets/schedules/etc. show up without a manual reload.
      await queryClient.invalidateQueries({ queryKey: ['installed-components', currentProject.id] });
      await queryClient.invalidateQueries({ queryKey: ['primitives', currentProject.id] });
      await queryClient.invalidateQueries({ queryKey: ['definitions', currentProject.id] });
      await queryClient.invalidateQueries({ queryKey: ['installed-resources', currentProject.id] });

      if (rolledBack) {
        notify.error(`Nothing was added. The project didn't open with the new steps in it, so they were taken out again:\n\n${rolledBack}`);
        void offerClaude(task.trim(), rolledBack);
      } else if (failed === 0) {
        const open = sayUnfinished(plan.picks.map((p) => p.config));
        const added = `Added ${installed} step${installed === 1 ? '' : 's'} to your project.`;
        if (open) notify.warning(`${added} Still needed before it can run: ${open}. Click a box marked "Needs setup" to fill it in.`, 15_000);
        else notify.success(added);
      } else if (installed === 0) {
        notify.error(`None of the ${plan.picks.length} steps could be added:\n${errors.join('\n')}`, 30_000);
      } else {
        notify.warning(`Added ${installed} of ${plan.picks.length} steps. ${failed === 1 ? 'One' : failed} couldn't be added:\n${errors.join('\n')}`, 30_000);
      }
      if (warnings.length > 0) {
        notify.warning(`Some applied config differs from the plan:\n${warnings.join('\n')}`);
      }
      setPlan(null);
      setTask('');
      setHistory([]);
    } finally {
      setApplying(false);
    }
  };

  const answer = plan && answerIn(plan);

  const doing = thinking && !plan ? 'planning' : plan ? 'plan' : 'nothing';
  useEffect(() => {
    useAiBarState.setState({ doing });
    return () => useAiBarState.setState({ doing: 'nothing' });
  }, [doing]);

  // The file is the one thing people can point at but seldom know the path of. Filled in here, without asking the AI again,
  // unless it is another kind of file than the plan reads.
  const file = plan && openFile(plan.picks);
  const useFile = (path: string) => {
    if (!plan || !file) return;
    const kind = path.split('.').pop()?.toLowerCase() ?? '';
    if (file.kinds.length > 0 && !file.kinds.includes(kind)) {
      void submit(`The file is ${path}`);
      return;
    }
    const picks = plan.picks.map((p, i) => (i === file.pick ? { ...p, config: fillIn(p.config, file.path, path) } : p));
    const done = picks.every((p) => !sayUnfinished(p.config));
    const next = { ...plan, picks, clarifying_question: done ? null : plan.clarifying_question };
    setPlan(next);
    setHistory((h) => [...h, { role: 'user', content: `The file is ${path}` }, { role: 'assistant', content: JSON.stringify(next) }]);
  };
  const stillOpen = plan ? sayUnfinished(plan.picks.map((p) => p.config)) : '';

  const cancel = () => {
    setPlan(null);
    setRefinement('');
    setHistory([]);
  };

  return (
    <div data-ask-bar
      ref={rootRef}
      className={!narrow
        ? 'absolute bottom-4 left-1/2 -translate-x-1/2 z-30 w-full max-w-3xl px-4 pointer-events-none'
        : openWhenNarrow || thinking || plan
          ? 'fixed bottom-6 left-1/2 -translate-x-1/2 z-[60] w-[min(48rem,92vw)] px-4 pointer-events-none'
          : 'absolute bottom-4 right-4 z-30 pointer-events-none'}
    >
      {narrow && !(openWhenNarrow || thinking || plan) ? (
        <button
          onClick={() => setOpenWhenNarrow(true)}
          className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-full bg-white border border-gray-200 shadow-lg text-sm font-medium text-gray-800 hover:border-primary/40"
        >
          <Sparkles className="w-4 h-4 text-primary" /> Ask AI
        </button>
      ) : (
      <>
      {narrow && (
        <div className="flex justify-end mb-1">
          <button
            onClick={() => setOpenWhenNarrow(false)}
            className="pointer-events-auto p-1 rounded-full bg-white border border-gray-200 shadow text-gray-500 hover:text-gray-800"
            aria-label="Hide the AI bar"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {plan && (
        <div className="mb-2 bg-white border border-gray-200 rounded-lg shadow-xl overflow-hidden pointer-events-auto">
          <div className="px-4 py-2.5 border-b border-gray-100 bg-gray-50 flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-4 h-4 text-primary flex-shrink-0" />
              <span className="text-sm font-medium text-gray-900 truncate">
                {plan.picks.length === 0 && plan.clarifying_question
                  ? 'Dagster AI has a question'
                  : answer ? 'Dagster AI’s answer' : `Dagster AI plan · ${plan.picks.length} step${plan.picks.length === 1 ? '' : 's'}`}
              </span>
            </div>
            <button
              onClick={cancel}
              disabled={applying}
              className="p-1 text-gray-400 hover:text-gray-600 rounded"
              aria-label="Dismiss plan"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="max-h-[min(30rem,48vh)] overflow-y-auto">
            {/* Plain words first for people new to Dagster; component ids, raw config (where an AI-guessed column
                like `purchase_price` shows up before applying), model and tokens stay one click away under Details. */}
            {plan.clarifying_question && (
              <div className="px-4 py-2.5 border-b border-gray-100 bg-indigo-50/60">
                <div className="text-sm text-gray-900">{plan.clarifying_question.question}</div>
                {(plan.clarifying_question.options || []).length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {(plan.clarifying_question.options || []).map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        disabled={thinking || applying}
                        onClick={() => void submit(opt)}
                        className="px-2.5 py-1 text-xs rounded-full border border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                )}
                {file && <div className="mt-2"><PathPickerButton mode="file" label="Choose a file…" title="Choose the file to read" onPicked={useFile} /></div>}
                <div className="mt-1.5 text-xs text-gray-500">
                  {(plan.clarifying_question.options || []).length > 0 ? 'Pick one, or type your own answer below.' : file ? 'Or type a path or web address below.' : 'Type your answer below.'}
                </div>
              </div>
            )}
            {!plan.clarifying_question && stillOpen && (
              <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-b border-gray-100 bg-amber-50 text-sm text-amber-900">
                <span>Still needed: {stillOpen}. You can also fill it in later.</span>
                {file && <PathPickerButton mode="file" label="Choose a file…" title="Choose the file to read" onPicked={useFile} />}
              </div>
            )}
            {answer && <p className="px-4 py-3 text-sm text-gray-900 whitespace-pre-line">{answer}</p>}
            {plan.picks.length > 0 && <div className="px-4 py-2.5 border-b border-gray-100">
              <PlanSteps
                picks={plan.picks}
                summary={plan.summary}
                modelUsed={plan.model_used}
                tokens={plan.tokens_prompt + plan.tokens_completion}
                tokensCached={plan.tokens_cached}
              />
            </div>}
            {currentProject && <PlanNotes projectId={currentProject.id} notes={plan.notes} />}
          </div>

          {/* Refinement input */}
          <div className="px-4 py-2 bg-gray-50 border-t border-gray-100">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={thinking && progress ? progress : refinement}
                onChange={(e) => setRefinement(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && refinement.trim()) {
                    e.preventDefault();
                    submit(refinement.trim());
                  }
                }}
                placeholder={plan.picks.length === 0 && plan.clarifying_question ? 'Type your answer…' : answer ? 'Ask something else, or say what to change' : "Anything to change? For example: 'only the last week' or 'run it on Mondays'"}
                disabled={thinking || applying}
                className="flex-1 px-3 py-1.5 text-sm bg-white border border-gray-200 rounded focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary placeholder-gray-400 disabled:opacity-50"
              />
              <button
                onClick={() => submit(refinement.trim())}
                disabled={!refinement.trim() || thinking || applying}
                className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-primary hover:bg-primary/10 rounded disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {thinking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                {answer || (plan.clarifying_question && plan.picks.length === 0) ? 'Send' : 'Change it'}
              </button>
            </div>
          </div>

          <div className="px-4 py-2 bg-white flex items-center justify-end gap-2">
            {applying && <span role="status" className="mr-auto text-xs text-gray-600">{applyStatus}</span>}
            <button
              onClick={cancel}
              disabled={applying}
              className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded"
            >
              {answer ? 'Close' : 'Cancel'}
            </button>
            {!answer && <button
              onClick={apply}
              disabled={applying || thinking || plan.picks.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded hover:bg-accent disabled:opacity-50"
            >
              {applying ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Adding…
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  Add to my project
                </>
              )}
            </button>}
          </div>
        </div>
      )}

      <div className="bg-white border border-gray-200 rounded-2xl shadow-lg pointer-events-auto">
        {providers && !providers.any_available && signedOutProgram(providers) ? (
          // The chosen program is the only planner and it is signed out: say so before the person types a request, instead of
          // failing a minute later with the CLI's "Not logged in · Please run /login".
          <div className="flex items-start gap-3 px-4 py-3">
            <Sparkles className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 text-sm">
              <div className="font-semibold text-gray-900 mb-1">{setupText(providers).title} to use the AI planner</div>
              <div className="text-xs text-gray-600 space-y-2">
                <div>
                  {setupText(providers).text}
                </div>
                <div className="flex flex-wrap gap-2">
                  <AiProgramButtons ai={providers} onChange={setProviders} />
                  <button
                    onClick={recheckSignIn}
                    disabled={recheckingSignIn}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-60"
                  >
                    {recheckingSignIn ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                    I've signed in, check again
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : providers && !providers.any_available ? (
          // No API keys — surface actionable setup instructions instead of
          // letting the user type and hit an opaque error.
          <div className="flex items-start gap-3 px-4 py-3">
            <Sparkles className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 text-sm">
              <div className="font-semibold text-gray-900 mb-1">
                {hasProgram ? 'Turn on the AI planner' : 'Set up the AI planner'}
              </div>
              <div className="text-xs text-gray-600 space-y-2">
                <div>{setupText(providers).text}</div>
                <DetectedLocalModel />
                <div className="flex flex-wrap items-center gap-2">
                  <AiProgramButtons ai={providers} onChange={setProviders} />
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
          {runError && !thinking && (
            <div role="alert" className="mx-4 mt-2.5 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-400/30 dark:bg-red-500/10 dark:text-red-200">
              <div className="flex-1 min-w-0">
                <div className="font-medium">The AI stopped before it could make a plan.</div>
                <div className="mt-0.5 break-words">{runError.message}</div>
                {runError.lastStep && <div className="mt-0.5 opacity-70">Last thing it was doing: {runError.lastStep}</div>}
              </div>
              <button onClick={() => submit()} className="shrink-0 font-medium underline">Try again</button>
              <button onClick={() => setRunError(null)} aria-label="Dismiss" className="shrink-0"><X className="w-3.5 h-3.5" /></button>
            </div>
          )}
          <div className="flex items-start gap-2 px-4 py-2.5">
            <Sparkles className="w-5 h-5 text-primary flex-shrink-0 mt-1" />
            <textarea
              ref={inputRef}
              value={thinking && progress ? progress : task}
              onChange={(e) => setTask(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder="Ask Dagster AI to build a pipeline (e.g. 'Ingest sales.csv, join with customers, aggregate by month, write to CSV')"
              rows={1}
              disabled={thinking || applying}
              className={`flex-1 resize-none border-none outline-none text-sm placeholder-gray-400 bg-transparent max-h-[120px] py-1 ${thinking && progress ? 'italic text-gray-500' : ''}`}
            />
            <div className="flex items-center gap-1 flex-shrink-0">
              {currentProject && (
                <button
                  onClick={() => setShowNotes(true)}
                  title="What the AI knows about this project"
                  aria-label="Project notes for the AI"
                  className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-800"
                >
                  <BookOpen className="w-3.5 h-3.5" />{noteCount > 0 && <span>{noteCount}</span>}
                </button>
              )}
              <div className="relative">
                <button
                  onClick={() => setShowModelMenu((v) => !v)}
                  disabled={thinking || applying}
                  className="flex items-center gap-1 px-2 py-1 text-xs text-gray-500 hover:text-gray-900 rounded"
                  title="Choose model"
                >
                  {availableModels.find((m) => m.value === model)?.label.split(' (')[0] ?? model}
                  <ChevronDown className="w-3 h-3" />
                </button>
                {showModelMenu && (
                  <div className="absolute bottom-full right-0 mb-1 min-w-[220px] bg-white border border-gray-200 rounded-md shadow-lg py-1 z-50">
                    {availableModels.map((m) => (
                      <button
                        key={m.value}
                        onClick={() => {
                          chosen.current = true;
                          setModel(m.value);
                          setShowModelMenu(false);
                        }}
                        className={`w-full text-left px-3 py-1.5 text-xs hover:bg-gray-50 ${
                          model === m.value ? 'text-primary font-medium' : 'text-gray-700'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                    {providers && (!providers.openai_available || !providers.anthropic_available) && (
                      <button
                        onClick={openSettings}
                        className="w-full text-left border-t border-gray-100 mt-1 px-3 py-1.5 text-[10px] text-gray-400 italic hover:text-primary hover:bg-gray-50"
                      >
                        {providers.openai_available ? 'Anthropic key not set' : 'OpenAI key not set'} — add it in Settings to unlock more models
                      </button>
                    )}
                  </div>
                )}
              </div>
              <button
                onClick={() => submit()}
                disabled={!task.trim() || thinking || applying}
                className="p-1.5 rounded-full bg-primary text-primary-foreground hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                aria-label="Submit"
              >
                {thinking ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-4 h-4" />}
              </button>
            </div>
          </div>
          </>
        )}
      </div>

      {showNotes && currentProject && (
        <ProjectNotesDialog projectId={currentProject.id} projectName={currentProject.name} onClose={() => setShowNotes(false)} onChanged={(n) => setNoteCount(n.length)} />
      )}

      {claudeOffer && currentProject && createPortal(
        <div className="fixed inset-0 z-[70] bg-black/40 flex items-center justify-center p-4">
          <CloseOnEsc onClose={() => setClaudeOffer(null)} />
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl max-h-[90vh] overflow-y-auto p-4">
            <div className="flex items-start justify-between gap-3 mb-2">
              <p className="text-sm text-gray-700 min-w-0">
                <span className="font-medium text-gray-900">Your request: </span>{claudeOffer.task}
              </p>
              <button onClick={() => setClaudeOffer(null)} aria-label="Close" className="flex-shrink-0">
                <X className="w-4 h-4 text-gray-400 hover:text-gray-600" />
              </button>
            </div>
            <AiFixPanel
              projectId={currentProject.id}
              task={claudeOffer.task}
              errorText={claudeOffer.context}
              quietIfUnavailable
              onKept={async () => {
                setClaudeOffer(null);
                setPlan(null); setTask(''); setHistory([]);
                await queryClient.invalidateQueries({ queryKey: ['primitives', currentProject.id] });
                await queryClient.invalidateQueries({ queryKey: ['definitions', currentProject.id] });
                try {
                  const { projectsApi } = await import('@/services/api');
                  await projectsApi.regenerateAssets(currentProject.id, false);
                } catch { /* the reload below still picks up whatever loaded */ }
                await loadProject(currentProject.id, { silent: true });
                notify.success('Done: the new step is in your project.');
              }}
            />
          </div>
        </div>,
        document.body,
      )}
      </>
      )}
    </div>
  );
}
