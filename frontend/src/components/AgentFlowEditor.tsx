import { useContext, useEffect, useId, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2, Workflow, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useLiveAgent } from '@/lib/liveAgent';
import { inPlace } from '@/lib/pipelines';
import { NewOnPlus } from '@/lib/livePlace';
import { connectionsApi } from '@/services/api';
import { ANSWER_PROVIDERS } from '@/lib/ragQuery';
import { useProjectStore } from '@/hooks/useProject';
import { useStepKey } from '../hooks/useStepKey';
import {
  addFlowStep, COMMON_STEPS, branchesOf, branchName, branchFor, changeFlowStep, DETAIL_TYPES, detailsOf, goalOf, INPUT, modelOf, modelsIn, moveFlowStep, readable, reading, readsFrom, removeFlowStep, renameFlowStep,
  settleBranches, stepAdvice, STEP_GROUPS, STEP_KINDS, stepLabel, stepsOf, withDetails, withDoer, withGoal, withModel, type Step,
} from '@/lib/agentFlow';
import { agentProblems, onShowAgentProblem, type AgentPart, type AgentProblem } from '@/lib/agentProblems';
import { useFolded } from './SidePanel';
import { AgentCanvas } from './AgentCanvas';
import { openSlack, settleReply } from '@/lib/agentSlack';
import { AgentLookups } from './AgentLookups';
import { DelegateFields } from './DelegateFields';
import { EVENTS, eventOf, fromTeams, isAsked, onlyConnection, RUN_INPUT } from '@/lib/agentTriggers';
import { EventFields, FlowOutput, SlackInFields, useSlackConnection, withSource } from './AgentSlack';
import { Field, HEADING, INPUT_CLASS, Instructions, LINK, NameInput, Raw } from './AgentFields';
import { ApprovalFields, ComponentFields, OutcomeFields, PythonFields, RuleFields, TimesField, ToolFields } from './AgentStepFields';
import { ClaudeCloudTaskFields } from './ClaudeCloudTaskFields';
import { HermesStepFields, ProgramStepFields, WhoDecides } from './ProgramStepFields';
import { CAN_TYPESAFE, isProgram } from '@/lib/programStep';
import { canChangeDoer, DOERS, withTicked } from '@/lib/doneBy';
import { WhoDoesIt } from './WhoDoesIt';
import { ClaudeStepFields } from './ClaudeStepFields';
import { FlowPicture } from './FlowPicture';
import { AgentTryPanel } from './AgentTry';
import { useAgentTry } from '@/lib/agentTry';
import { firstModel, ModelFields, modelIsReady } from './KnowledgeFields';
import { useClaudeModel } from '@/hooks/useClaudeHere';
import { CLAUDE_CODE, needsTools } from '@/lib/claudeCodeModel';
import { BACKUP_SINCE, nameOf } from '@/lib/backupModel';
import { isOlder } from '@/lib/agentLookups';
import { useLibraryVersion } from '@/lib/libraryVersion';
import { BackupAI } from './BackupAI';
import { claudeName } from '@/lib/claudeModels';
import { RetiredModelHint } from './RetiredModelHint';
import { LocalFileNotice, PathBrowseButton } from './PathField';

type Settings = Record<string, any>;

const MOVE = 'rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent';
const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

const waits = (s: Step, steps: Step[]) => { const way = branchFor(s, steps); return way ? `, only for "${branchName(steps.find((x) => x.id === way.from), way.branch)}"` : ''; };

const INPUT_KINDS: Record<string, string> = {
  upstream_asset: 'From this project', literal: 'My own text', asked: 'Typed in when I run it', file: 'A file', url: 'A web page',
};

/** An agent as a list of steps: what goes in, what each step does with it, and which model does the work. */
export function AgentFlowEditor({ attributes: given, onChange: changed, startOnCanvas = false, canvasAction, output = true }: {
  attributes: Settings;
  onChange: (next: Settings) => void;
  /** Opens as a drawing instead of this form. Both change the same settings. */
  startOnCanvas?: boolean;
  /** What finishes the job from the canvas, where that isn't going back to the form. */
  canvasAction?: ReactNode;
  /** Whether it asks where the answer goes. */
  output?: boolean;
}) {
  const components = useProjectStore((s) => s.currentProject?.components);
  const live = useLiveAgent();
  /** One that is live already: what is around it stays. */
  const fixed = !useContext(NewOnPlus) && live;
  const attributes = useMemo(() => (!fixed ? openSlack(components ?? [], given) : isAsked(given) ? { ...given, source: { kind: 'asked' } } : given), [fixed, components, given]);
  const onChange = (next: Settings) => {
    const now = settleReply(settleBranches(next, attributes), attributes);
    changed(fixed && isAsked(now) ? { ...now, source: { kind: 'literal', text: RUN_INPUT } } : now);
  };
  const [canvas, setCanvas] = useState(startOnCanvas);
  const [first] = useState(() => JSON.stringify(given));
  const trying = useAgentTry(useProjectStore((s) => s.currentProject?.id));
  // With one step there is nothing to choose between, so it starts open.
  const [open, setOpen] = useState<number | null>(() => (stepsOf(attributes).length === 1 ? 0 : null));
  const [adding, setAdding] = useState<number | null>(null);
  const [dragged, setDragged] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const justDragged = useRef(false);
  const steps = stepsOf(attributes);
  const simple = steps.length === 1 && canChangeDoer(steps[0], true);
  const keyMissing = useModelKey(attributes) === false;
  const problems: AgentProblem[] = [...agentProblems(attributes, output), ...(keyMissing ? [{ part: 'answer' as const, text: 'The key of its AI model is still empty.' }] : [])];
  // With several steps the form is in parts. It opens at what is still to do.
  const tabbed = steps.length > 1;
  const answers = output && !fromTeams(attributes), thinks = modelsIn(attributes).length > 0;
  const last = answers && thinks ? 'Answer and AI' : answers ? 'Answer' : thinks ? 'AI model' : ''; // short, so that it fits next to the map
  const parts: [AgentPart, string][] = [['start', 'Starts with'], ['steps', 'Steps'], ...(last ? [['answer', last] as [AgentPart, string]] : [])];
  const [chosen, setPart] = useState<AgentPart>(() => (tabbed && problems[0]?.part) || 'steps');
  const part = parts.some(([p]) => p === chosen) ? chosen : 'steps';
  const elsewhere = tabbed ? problems.find((p) => p.part !== part || (p.step !== undefined && p.step !== open)) : undefined;
  const panels = useRef<Partial<Record<AgentPart, HTMLElement | null>>>({});
  const show = (p: AgentProblem) => {
    setPart(p.part);
    if (p.step !== undefined) { setAdding(null); setOpen(p.step); }
    setTimeout(() => (p.step === undefined ? panels.current[p.part] : panels.current.steps?.querySelector(`[data-flow-step="${p.step}"]`) ?? panels.current.steps)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
  };
  const shower = useRef<(text: string) => void>(() => {});
  shower.current = (text) => { const p = problems.find((x) => x.text === text); if (p) show(p); };
  useEffect(() => onShowAgentProblem((text) => shower.current(text)), []);
  const id = useId();
  // All parts stay, so what was typed in one isn't lost by looking at another.
  const panel = (p: AgentPart) => ({ ref: (el: HTMLElement | null) => { panels.current[p] = el; }, className: 'space-y-4', ...(tabbed ? { role: 'tabpanel', id: `${id}-${p}`, 'aria-labelledby': `${id}-tab-${p}`, hidden: part !== p } : {}) });
  const add = (op: string, at: number) => { onChange(addFlowStep(attributes, op, at)); setAdding(null); setOpen(at); setPart('steps'); };
  const move = (from: number, to: number) => {
    if (from === to) return;
    onChange(moveFlowStep(attributes, from, to));
    setAdding(null);
    setOpen((o) => (o === null ? null : o === from ? to : from < o && o <= to ? o - 1 : to <= o && o < from ? o + 1 : o));
  };

  // Followed by hand: the desktop app takes the browser's own dragging for files dropped on it.
  const startDrag = (down: PointerEvent, from: number) => {
    justDragged.current = false;
    if (steps.length < 2 || down.button !== 0 || down.pointerType === 'touch') return;
    let to: number | null = null;
    const follow = (e: globalThis.PointerEvent) => {
      if (!justDragged.current && Math.abs(e.clientY - down.clientY) < 6) return;
      justDragged.current = true;
      e.preventDefault();
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-flow-step]');
      to = row ? Number(row.getAttribute('data-flow-step')) : null;
      setDragged(from);
      setOver(to);
    };
    const end = (e: globalThis.PointerEvent) => {
      for (const [name, fn] of [['pointermove', follow], ['pointerup', end], ['pointercancel', end]] as const) window.removeEventListener(name, fn);
      setDragged(null);
      setOver(null);
      if (e.type === 'pointerup' && to !== null) move(from, to);
    };
    for (const [name, fn] of [['pointermove', follow], ['pointerup', end], ['pointercancel', end]] as const) window.addEventListener(name, fn);
  };

  return (
    <div className={`space-y-4 ${dragged !== null ? 'cursor-grabbing select-none' : ''}`}>
      {canvas && <AgentCanvas attributes={attributes} onChange={onChange} trying={trying} unsaved={() => JSON.stringify(given) !== first} onClose={() => { setCanvas(false); setOpen(null); }} action={canvasAction} />}
      {tabbed && (
        <div>
          <div role="tablist" aria-label="Parts of this agent" className="flex flex-wrap gap-x-3 border-b border-gray-200">
            {parts.map(([p, label]) => (
              <button key={p} type="button" role="tab" id={`${id}-tab-${p}`} aria-selected={part === p} aria-controls={`${id}-${p}`} onClick={() => setPart(p)}
                className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-0.5 pb-2 text-sm ${part === p ? 'border-violet-600 font-medium text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900'}`}>
                {label}{problems.some((x) => x.part === p) && <span className="h-1.5 w-1.5 rounded-full bg-amber-500"><span className="sr-only">, still to do</span></span>}
              </button>
            ))}
          </div>
          {elsewhere && <p className="mt-2 text-xs text-amber-800">Still to do: {elsewhere.text} <button type="button" onClick={() => show(elsewhere)} className="font-medium text-primary hover:underline">Show me</button></p>}
        </div>
      )}
      <div {...panel('start')}><FlowInput attributes={attributes} onChange={onChange} /></div>
      <div {...panel('steps')}>
      <section aria-label="Steps">
        <div className="mb-1.5 flex items-center justify-between">
          <h4 className={HEADING}>What it does</h4>
          <button type="button" onClick={() => setCanvas(true)} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:border-violet-400"><Workflow className="h-3.5 w-3.5 text-violet-600" /> Open the canvas</button>
        </div>
        {steps.length > 1 && <div className="mb-3"><FlowPicture attributes={attributes} open={open} onOpen={(i) => setOpen(open === i ? null : i)} /></div>}
        {/* An agent of one step is only its instructions and what it may use: nothing to open or to put in order. */}
        {simple && <div className="space-y-3"><StepFields attributes={attributes} step={steps[0]} index={0} onChange={onChange} /></div>}
        <ol>
          {!simple && steps.map((step, i) => (
            <li key={i} data-flow-step={i}>
              {adding === i ? <StepKinds onPick={(op) => add(op, i)} onClose={() => setAdding(null)} /> : (
                <div className="group flex h-6 items-center justify-center">
                  <button type="button" onClick={() => setAdding(i)} aria-label={`Add a step before ${readable(step.id)}`} title="Add a step here"
                    className="flex h-5 w-5 items-center justify-center rounded-full border border-gray-200 bg-white text-gray-400 hover:border-violet-400 hover:text-violet-600"><Plus className="h-3 w-3" /></button>
                </div>
              )}
              <div className={`rounded-md border bg-white ${dragged !== null && dragged !== i && over === i ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-200'} ${dragged === i ? 'opacity-50' : ''}`}>
                <div onPointerDown={(e) => startDrag(e, i)} onClickCapture={(e) => { if (justDragged.current) { e.stopPropagation(); e.preventDefault(); } }}
                  className="flex items-center rounded-md hover:bg-gray-50">
                <button type="button" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i} className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left">
                  <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-violet-100 text-[11px] font-semibold text-violet-700">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-gray-900">{readable(step.id)}</span>
                    <span className="block text-xs text-gray-500">{stepLabel(step.op)}. Reads {listOf(readsFrom(step).map((id) => (id === INPUT ? 'what goes in' : readable(id))))}{waits(step, steps)}.</span>
                  </span>
                  {open === i ? <ChevronDown className="h-4 w-4 flex-shrink-0 text-gray-400" /> : <ChevronRight className="h-4 w-4 flex-shrink-0 text-gray-400" />}
                </button>
                {steps.length > 1 && (
                  <span className="flex flex-shrink-0 pr-1.5">
                    <button type="button" disabled={i === 0} onClick={() => move(i, i - 1)} aria-label={`Move ${readable(step.id)} up`} title="Move up" className={MOVE}><ArrowUp className="h-3.5 w-3.5" /></button>
                    <button type="button" disabled={i === steps.length - 1} onClick={() => move(i, i + 1)} aria-label={`Move ${readable(step.id)} down`} title="Move down" className={MOVE}><ArrowDown className="h-3.5 w-3.5" /></button>
                  </span>
                )}
                </div>
                {open === i && (
                  <div className="space-y-3 border-t border-gray-100 px-2.5 py-3">
                    <StepFields attributes={attributes} step={step} index={i} onChange={onChange} />
                    {steps.length > 1 && (
                      <button type="button" onClick={() => { onChange(removeFlowStep(attributes, step.id)); setOpen(null); }} className="inline-flex items-center gap-1 text-xs text-red-600 hover:underline">
                        <Trash2 className="h-3.5 w-3.5" /> Remove this step
                      </button>
                    )}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
        {adding === steps.length ? <StepKinds onPick={(op) => add(op, steps.length)} onClose={() => setAdding(null)} /> : (
          <button type="button" onClick={() => setAdding(steps.length)} className={`${LINK} mt-2`}><Plus className="h-3.5 w-3.5" /> Add a step</button>
        )}
      </section>
      </div>
      <div {...panel('answer')}>
        {output && <FlowOutput attributes={attributes} onChange={onChange} />}
        <FlowModel attributes={attributes} onChange={onChange} />
      </div>
      {steps.length > 0 && !canvas && !live && (
        <section>
          <h4 className={`${HEADING} mb-1.5`}>See what it does</h4>
          <AgentTryPanel attributes={attributes} trying={trying} onUse={(s, more) => onChange({ ...attributes, ...more, steps: s })} onPick={(id) => { setPart('steps'); setOpen(steps.findIndex((s) => s.id === id)); }} />
        </section>
      )}
    </div>
  );
}

function StepKinds({ onPick, onClose }: { onPick: (op: string) => void; onClose: () => void }) {
  const [all, setAll] = useFolded('agentSteps.all');
  const live = useLiveAgent();
  // Its code would be a file of its own.
  const kind = (op: string) => (live && op === 'handoff' ? null :
    <button key={op} type="button" onClick={() => onPick(op)} className="block w-full border-t border-gray-100 px-2.5 py-1.5 text-left hover:bg-gray-50">
      <span className="block text-sm text-gray-900">{STEP_KINDS[op].label}</span>
      <span className="block text-xs text-gray-500">{STEP_KINDS[op].help}</span>
    </button>
  );
  return (
    <div role="group" aria-label="Add a step" className="my-2 rounded-md border border-violet-300 bg-white">
      <div className="flex items-center justify-between px-2.5 py-1.5">
        <span className={HEADING}>What should it do here?</span>
        <button type="button" onClick={onClose} aria-label="Close" className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
      </div>
      <div className="max-h-96 overflow-y-auto">
        {all ? STEP_GROUPS.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h5 className="border-t border-gray-100 bg-gray-50 px-2.5 py-1 text-xs font-medium text-gray-500">{g.title}</h5>
            {g.ops.map(kind)}
          </section>
        )) : COMMON_STEPS.map(kind)}
      </div>
      <button type="button" onClick={() => setAll(!all)} className={`${LINK} w-full border-t border-gray-100 px-2.5 py-2`}>{all ? 'Show fewer' : `${Object.keys(STEP_KINDS).length - COMMON_STEPS.length} more kinds of steps`}</button>
    </div>
  );
}

const STARTS: Record<string, string> = { slack: 'A Slack message', ...Object.fromEntries(Object.entries(EVENTS).map(([id, k]) => [id, k.label])) };
const QUEUES = ['kafka', 'sqs', 'pubsub', 'rabbitmq', 'servicebus'];
export function FlowInput({ attributes, onChange }: { attributes: Settings; onChange: (next: Settings) => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const components = project?.components;
  const live = useLiveAgent();
  // On Dagster+ it can only read what is in its own project, not everything else in the deployment.
  const nodes = useMemo(() => (project && live !== null ? inPlace(project, live) : project)?.graph.nodes, [project, live]);
  const fixed = !useContext(NewOnPlus) && live;
  const [more, setMore] = useState(false);
  const [byItself, setByItself] = useState(false);
  const source: Settings = attributes.source ?? {};
  // Each thing that can start it is a choice of its own.
  const kind = eventOf(attributes) ? source.event : source.kind ?? 'literal';
  const own = new Set(stepsOf(attributes).map((s) => `${attributes.asset_name_prefix}_${s.id}`));
  const others = useMemo(() => (nodes ?? []).filter((n: any) => n.node_kind === 'asset' || n.type === 'asset').map((n) => String((n.data as any)?.asset_key || n.id)), [nodes]).filter((k) => !own.has(k));
  // What was filled in for each kind, so trying another one doesn't lose it.
  const kept = useRef<Record<string, Settings>>({});
  kept.current[kind] = source;
  const slack = useSlackConnection();
  const set = (next: Settings) => onChange(withSource(attributes, next, slack));
  const start: Record<string, Settings> = { literal: { text: '' }, upstream_asset: { upstream_asset_key: others[0] ?? '' }, file: { path: '' }, url: { url: '' }, slack: { connection: slack, channels: [], listens: 'mention' },
    ...Object.fromEntries(Object.entries(EVENTS).map(([event, k]) => [event, { event, settings: { ...k.start, ...onlyConnection(components, event) } }])) };
  const pick = (id: string) => { if (id !== kind) set({ ...(kept.current[id] ?? start[id]), kind: EVENTS[id] ? 'event' : id }); };
  const chip = ([id, label]: [string, string]) => (
    <button key={id} type="button" aria-pressed={kind === id} onClick={() => pick(id)}
      className={`rounded-md border px-2.5 py-1 text-xs ${kind === id ? 'border-violet-500 bg-violet-50 font-medium text-violet-800' : 'border-gray-300 bg-white text-gray-700 hover:border-violet-300'}`}>{label}</button>
  );

  return (
    <section aria-label="What goes in">
      <h4 className={HEADING}>What goes in</h4>
      <div role="group" aria-label="Where it comes from" className="mt-1 flex flex-wrap gap-1.5">
        {Object.entries({ ...INPUT_KINDS, ...(INPUT_KINDS[kind] || STARTS[kind] ? {} : { [kind]: readable(kind) }) } as Record<string, string>).map(chip)}
      </div>
      {fixed ? <p className="mt-2 text-xs text-gray-500">What starts it, and where its answer is posted, are parts of their own in {fixed}. They stay as they are.</p> : !byItself && !STARTS[kind] ? <button type="button" onClick={() => setByItself(true)} className={`${LINK} mt-2`}><Plus className="h-3.5 w-3.5" /> Start it by itself instead</button> : <>
      <h5 className="mt-2 text-xs text-gray-500">Or start it by itself, when there is</h5>
      <div role="group" aria-label="What starts it" className="mt-1 flex flex-wrap gap-1.5">
        {Object.entries(STARTS).filter(([id]) => more || id === kind || !QUEUES.includes(id)).map(chip)}
        {!more && <button type="button" onClick={() => setMore(true)} className="px-1.5 text-xs text-primary hover:underline">More</button>}
      </div>
      </>}
      <div className="mt-1.5">
        {kind === 'literal' && <textarea aria-label="Text that goes in" rows={4} value={source.text ?? ''} onChange={(e) => set({ ...source, kind, text: e.target.value })} placeholder="A question, a document, or one item per line" className={INPUT_CLASS} />}
        {kind === 'upstream_asset' && (others.length === 0 && !source.upstream_asset_key
          ? <p className="text-xs text-gray-500">{live === '' ? 'Pick which project it goes in first.' : 'This project has no tables or files yet. Add some data first, or pick another kind.'}</p>
          : (
            <select aria-label="Table or file to read" value={source.upstream_asset_key ?? ''} onChange={(e) => set({ ...source, upstream_asset_key: e.target.value })} className={INPUT_CLASS}>
              {[...new Set([source.upstream_asset_key, ...others])].filter(Boolean).map((k) => <option key={k}>{k}</option>)}
            </select>
          ))}
        {kind === 'file' && (
          <>
            <div className="flex gap-1.5">
              <input aria-label="File to read" value={source.path ?? ''} onChange={(e) => set({ ...source, path: e.target.value })} placeholder="A text, Markdown or JSON file" className={INPUT_CLASS} />
              {!live && <PathBrowseButton name="path" kind="file" value={source.path} onPicked={(path) => set({ ...source, path })} />}
            </div>
            <LocalFileNotice value={source.path} />
          </>
        )}
        {kind === 'url' && <input aria-label="Web address to read" value={source.url ?? ''} onChange={(e) => set({ ...source, url: e.target.value })} placeholder="https://…" className={INPUT_CLASS} />}
        {kind === 'asked' && <p className="text-xs text-gray-500">You are asked for it each time you run it. A job or another program can pass it on too: it is the run's <code>agentic/input</code> tag.</p>}
        {eventOf(attributes) && <EventFields value={source as any} attributes={attributes} onChange={set} />}
        {kind === 'slack' && <SlackInFields value={source as any} onChange={set} />}
        {!INPUT_KINDS[kind] && !STARTS[kind] && <Raw value={source} onChange={set} />}
      </div>
    </section>
  );
}

/** Whether the key of its one AI model is filled in; undefined when that isn't known, or there is nothing to fill in. */
function useModelKey(attributes: Settings): boolean | undefined {
  const projectId = useProjectStore((s) => s.currentProject?.id) ?? '';
  const { data } = useQuery({ queryKey: ['saved-keys', projectId], queryFn: () => connectionsApi.keys(projectId), enabled: !!projectId });
  const now = modelOf(attributes);
  const live = useLiveAgent();
  if (live) return undefined;
  if (modelsIn(attributes).length !== 1 || !now.model || now.connection || !now.apiKeyEnvVar) return undefined;
  return data && !!data.keys.find((k) => k.name === now.apiKeyEnvVar)?.filled_in;
}

export function FlowModel({ attributes, onChange }: { attributes: Settings; onChange: (next: Settings) => void }) {
  const models = modelsIn(attributes);
  const now = modelOf(attributes);
  const projectId = useProjectStore((s) => s.currentProject?.id) ?? '';
  const claude = useClaudeModel(projectId);
  const { data: library } = useLibraryVersion(projectId);
  const backups: string[] = Array.isArray(attributes.fallback_models) ? attributes.fallback_models : [];
  const canBackUp = backups.length > 0 || (!!library?.installed && !isOlder(library.installed, BACKUP_SINCE));
  const missing = useModelKey(attributes) === false || !modelIsReady(now);
  // One line while nothing needs doing. Once open it stays, also when the key that was missing is filled in.
  const [change, setChange] = useState(false);
  useEffect(() => { if (missing) setChange(true); }, [missing]);
  if (!models.length) return null;
  return (
    <section aria-label="AI model">
      <h4 className={`${HEADING} mb-1.5`}>AI model</h4>
      {models.length > 1 ? (<>
        <p className="text-xs text-gray-600">
          Its steps use different models: {models.join(', ')}.{' '}
          <button type="button" onClick={() => onChange(withModel(attributes, modelOf(attributes)))} className="text-primary hover:underline">Use {models[0]} for all</button>
        </p>
        {models.map((m) => <RetiredModelHint key={m} model={m} />)}
      </>) : !change ? (<>
        <p className="text-sm text-gray-800">{now.provider === CLAUDE_CODE ? `Claude Code on this computer, ${claudeName(now.model.split('/').pop()!)}` : `${ANSWER_PROVIDERS[now.provider]?.label ?? now.provider}, ${now.model.split('/').pop()}`}{' '}
          <button type="button" onClick={() => setChange(true)} className="ml-1 text-xs text-primary hover:underline">Change</button></p>
        {backups.length > 0 && <p className="text-xs text-gray-500">If it can’t answer: {backups.map(nameOf).join(', then ')}</p>}
        <RetiredModelHint model={now.model} />
      </>) : <ModelFields value={modelOf(attributes)} onChange={(m) => onChange(withModel(attributes, m))} claude={claude.found && !needsTools(attributes)} />}
      {canBackUp && (change || models.length > 1) && <div className="mt-3"><BackupAI projectId={projectId} model={now.model} value={backups} claude={claude.ready && !needsTools(attributes)} onChange={(v) => onChange({ ...attributes, fallback_models: v.length ? v : undefined })} /></div>}
    </section>
  );
}

export function StepFields({ attributes, step, index, onChange, specialist }: { attributes: Settings; step: Step; index: number; onChange: (next: Settings) => void; /** The one to show. */ specialist?: string }) {
  // Setting up a place to look things up takes a while, and what was typed meanwhile has to stay.
  const latest = useRef(attributes);
  latest.current = attributes;
  const set = (change: Settings) => onChange(changeFlowStep(latest.current, step.id, change));
  const part = (key: string, change: Settings) => set({ [key]: { ...step[key], ...change } });
  const earlier = [INPUT, ...stepsOf(attributes).slice(0, index).map((s) => s.id)];
  const reads = readsFrom(step);
  const way = branchFor(step, stepsOf(attributes));
  const alone = stepsOf(attributes).length === 1;
  const key = useStepKey(step, stepsOf(attributes));
  const advice = stepAdvice(step, stepsOf(attributes));
  const nameOf = (id: string) => (id === INPUT ? 'What goes in' : readable(id));
  const simple = alone && canChangeDoer(step, true);
  const name = <Field label={simple ? 'Name of its answer' : 'Name'}><NameInput label="Name" value={step.id} onChange={(id) => onChange(renameFlowStep(attributes, step.id, id))} /></Field>;
  // What it should do comes first, where that is what the step is about.
  const first = step.op in DOERS || step.op === 'llm_call';
  // The rest have one set of instructions, when they run a model at all.
  const instructions = (step.op === 'claude_code' || isProgram(step.op) || ('model' in step && !['plan', 'decide', 'verify'].includes(step.op))) && (
        <Instructions label={['classify', 'extract'].includes(step.op) ? 'Instructions (optional)' : 'Instructions'} value={step.system_prompt} onChange={(v) => set({ system_prompt: v || undefined })} />
      );
  const everything = (
      <details className="text-xs">
        <summary className="cursor-pointer select-none text-gray-500 hover:text-gray-700">Everything about this step</summary>
        <Raw value={step} onChange={(next) => onChange(changeFlowStep({ ...attributes, steps: stepsOf(attributes).map((s) => (s.id === step.id ? ({ id: step.id, op: step.op } as Step) : s)) }, step.id, { ...next, id: step.id }))} />
      </details>
  );

  return (
    <>
      {!simple && name}

      {step.inputs ? <p className="text-xs text-gray-600">Reads: {reads.map(nameOf).join(', ')}</p>
        : step.op === 'synthesize' ? (
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-gray-700">Combine</legend>
            {earlier.map((id) => (
              <label key={id} className="flex items-center gap-2 text-sm text-gray-800">
                <input type="checkbox" checked={reads.includes(id)} onChange={(e) => set({ source: undefined, sources: earlier.filter((x) => (x === id ? e.target.checked : reads.includes(x))) })} />
                {nameOf(id)}
              </label>
            ))}
          </fieldset>
        ) : earlier.length > 1 && (
          <Field label="Reads">
            <select value={way ? `${way.from}\n${way.branch}` : reads[0]} className={INPUT_CLASS} onChange={(e) => {
              const [from, branch] = e.target.value.split('\n');
              onChange({ ...latest.current, steps: stepsOf(latest.current).map((s, _i, all) => (s.id === step.id ? reading(s, from, branch, all) : s)) });
            }}>
              {earlier.flatMap((id) => [
                <option key={id} value={id}>{nameOf(id)}</option>,
                ...branchesOf(stepsOf(attributes).find((s) => s.id === id)).map((b) => <option key={`${id}\n${b}`} value={`${id}\n${b}`}>{nameOf(id)}, only for "{branchName(stepsOf(attributes).find((s) => s.id === id), b)}"</option>),
              ])}
              {way && !branchesOf(stepsOf(attributes).find((s) => s.id === way.from)).includes(way.branch) && <option value={`${way.from}\n${way.branch}`}>"{readable(way.branch)}", which is gone</option>}
            </select>
          </Field>
        )}

      {first && instructions}
      {canChangeDoer(step, alone) && <WhoDoesIt key={`who:${key}`} step={step} onChange={(next) => onChange(withDoer(latest.current, next, firstModel(useProjectStore.getState().currentProject?.components ?? [])))} />}
      {advice && <p className="text-xs text-amber-700">{advice}</p>}
      {step.op === 'classify' && <Labels value={step.labels ?? []} onChange={(labels) => set({ labels })} />}
      {step.op === 'extract' && <Details schema={step.output_schema} onChange={(output_schema) => set({ output_schema })} />}
      {step.op === 'delegate' && <DelegateFields step={step} set={set} />}
      {step.op === 'route' && <Specialists step={step} set={set} model={modelOf(attributes)} shown={specialist} />}
      {step.op === 'critique_loop' && (
        <>
          <Instructions label="Instructions for the writer" value={step.drafter?.system_prompt} onChange={(v) => part('drafter', { system_prompt: v })} />
          <Instructions label="Instructions for the critic" value={step.critic?.system_prompt} onChange={(v) => part('critic', { system_prompt: v })} />
          <TimesField label={step.until_score_gte ? 'Rounds of improvement, at most' : 'Rounds of improvement'} value={step.iterations ?? 2} max={5} onChange={(iterations) => set({ iterations })} />
          <Field label="Stop early when it's good enough" help="The critic scores each draft.">
            <select value={step.until_score_gte ?? ''} onChange={(e) => set({ until_score_gte: e.target.value ? Number(e.target.value) : undefined })} className={INPUT_CLASS}>
              <option value="">No, do every round</option>
              {[...new Set([70, 80, 90, 95, ...(step.until_score_gte ? [step.until_score_gte] : [])])].sort((x, y) => x - y).map((n) => <option key={n} value={n}>At {n} out of 100</option>)}
            </select>
          </Field>
        </>
      )}
      {step.op === 'debate' && (
        <>
          {(step.proposers ?? []).map((p: Settings, i: number) => (
            <Instructions key={i} rows={3} label={`View ${i + 1}`} value={p.system_prompt} onChange={(v) => set({ proposers: step.proposers.map((x: Settings, j: number) => (j === i ? { ...x, system_prompt: v } : x)) })} />
          ))}
          <Instructions rows={3} label="The judge" value={step.arbitrator?.system_prompt} onChange={(v) => part('arbitrator', { system_prompt: v })} />
        </>
      )}
      {(step.op === 'tool_use_loop' || (alone && step.op === 'llm_call')) && (
        <>
          <AgentLookups attributes={step} onChange={alone ? (c) => onChange({ ...latest.current, steps: stepsOf(latest.current).map((s) => (s.id === step.id ? withTicked(s, c) : s)) }) : set} />
        </>
      )}
      {step.op === 'claude_code' && <ClaudeStepFields step={step} set={set} />}
      {step.op === 'claude_cloud_task' && <ClaudeCloudTaskFields key={key} step={step} set={set} />}
      {step.op === 'hermes' ? <HermesStepFields key={key} step={step} set={set} /> : isProgram(step.op) && <ProgramStepFields key={key} step={step} set={set} />}
      {step.op === 'plan' && (
        <>
          <Instructions label="What should it achieve?" value={goalOf(step)} onChange={(v) => set(withGoal(v))} />
          <AgentLookups attributes={step.executor ?? {}} onChange={(c) => part('executor', c)} />
          <TimesField label="Tasks, at most" value={step.max_steps ?? 8} max={20} onChange={(max_steps) => set({ max_steps })} />
        </>
      )}
      {step.op === 'decide' && <OutcomeFields value={step.outcomes ?? {}} onChange={(outcomes) => set({ outcomes })} />}
      {step.op === 'verify' && !step.inputs && (
        <Field label="Check it against" help="What the answer should be based on, such as the text it was written from.">
          <select value={[step.evidence_source ?? []].flat()[0] ?? ''} onChange={(e) => set({ evidence_source: e.target.value })} className={INPUT_CLASS}>
            {earlier.map((id) => <option key={id} value={id}>{nameOf(id)}</option>)}
          </select>
        </Field>
      )}
      {step.op === 'best_of_n' && (
        <>
          <TimesField label="How many to write" value={step.n ?? 3} min={2} max={8} onChange={(n) => set({ n })} />
          {(step.select ?? 'verifier') === 'verifier' && step.verifier && <Instructions rows={2} label="What makes one better? (optional)" value={step.verifier.rubric} onChange={(v) => part('verifier', { rubric: v })} />}
        </>
      )}
      {step.op === 'approve' && <ApprovalFields attributes={attributes} step={step} set={set} onChange={onChange} />}
      {step.op === 'filter' && <RuleFields attributes={attributes} step={step} set={set} />}
      {step.op === 'group' && <RuleFields attributes={attributes} step={step} set={set} grouping />}
      {step.op === 'handoff' && <PythonFields attributes={attributes} step={step} set={set} />}
      {step.op === 'invoke_component' && <ComponentFields step={step} set={set} />}
      {step.op === 'mcp_call' && <ToolFields step={step} set={set} />}
      {CAN_TYPESAFE.includes(step.op) && <WhoDecides step={step} set={set} own={{ model: modelOf(attributes).model, key: attributes.llm_resource_key ? undefined : modelOf(attributes).apiKeyEnvVar }} />}
      {!first && instructions}

      {simple || step.op === 'tool_use_loop' ? (
        <details className="text-xs">
          <summary className="cursor-pointer select-none text-gray-500 hover:text-gray-700">More options</summary>
          <div className="mt-2 space-y-3">
            {simple && name}
            {step.op === 'tool_use_loop' && <TimesField label="Rounds of looking things up, at most" value={step.max_iterations ?? 10} max={50} onChange={(max_iterations) => set({ max_iterations })} />}
            {everything}
          </div>
        </details>
      ) : everything}
    </>
  );
}

function Labels({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  return (
    <Field label="Categories" help="Separate them with commas.">
      <input value={text} placeholder="urgent, normal, can wait" onChange={(e) => { setText(e.target.value); onChange([...new Set(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))]); }} className={INPUT_CLASS} />
    </Field>
  );
}

function Details({ schema, onChange }: { schema?: Settings; onChange: (schema: Settings) => void }) {
  const details = detailsOf(schema);
  const set = (next: typeof details) => onChange(withDetails(schema, next));
  const change = (i: number, c: Partial<(typeof details)[number]>) => set(details.map((d, j) => (j === i ? { ...d, ...c } : d)));
  const add = () => { let n = 'detail'; for (let i = 2; details.some((d) => d.name === n); i++) n = `detail_${i}`; set([...details, { name: n, type: 'string', description: '', schema: {} }]); };
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-xs font-medium text-gray-700">Details to find</legend>
      {details.map((d, i) => (
        <div key={i} className="space-y-1 rounded border border-gray-200 bg-gray-50 p-2">
          <div className="flex gap-1.5">
            <NameInput label="Detail" value={d.name} onChange={(name) => { if (!details.some((x) => x.name === name)) change(i, { name }); }} />
            <select aria-label={`Kind of ${readable(d.name)}`} value={d.type} onChange={(e) => change(i, { type: e.target.value })} className={`${INPUT_CLASS} !w-28`}>
              {Object.entries(DETAIL_TYPES).map(([id, t]) => <option key={id} value={id}>{t.label}</option>)}
              {!DETAIL_TYPES[d.type] && <option value={d.type}>{d.type}</option>}
            </select>
            <button type="button" onClick={() => set(details.filter((_, j) => j !== i))} aria-label={`Remove ${readable(d.name)}`} className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
          </div>
          <input aria-label={`What ${readable(d.name)} is`} value={d.description} onChange={(e) => change(i, { description: e.target.value })} placeholder="What it is (optional)" className={INPUT_CLASS} />
        </div>
      ))}
      <button type="button" onClick={add} className={LINK}><Plus className="h-3.5 w-3.5" /> Add a detail</button>
    </fieldset>
  );
}

function Specialists({ step, set, model, shown }: { step: Step; set: (change: Settings) => void; model: ReturnType<typeof modelOf>; shown?: string }) {
  const show = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shown) show.current?.scrollIntoView({ block: 'nearest' }); }, [shown]);
  const list: Settings[] = step.specialists ?? [];
  const latest = useRef(list);
  latest.current = list;
  const change = (i: number, c: Settings) => set({
    specialists: latest.current.map((s, j) => (j === i ? { ...s, ...c } : s)),
    ...(c.name && step.fallback === list[i].name ? { fallback: c.name } : {}),
  });
  const add = () => set({ specialists: [...list, { name: '', description: '', model: model.model, ...(!model.connection && model.apiKeyEnvVar ? { api_key_env_var: model.apiKeyEnvVar } : {}), system_prompt: '' }] });
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-xs font-medium text-gray-700">Specialists</legend>
      <label className="flex items-center gap-2 text-sm text-gray-800">
        <input type="checkbox" checked={!!step.per_item} onChange={(e) => set({ per_item: e.target.checked || undefined, output_join: e.target.checked ? 'records' : undefined })} />
        Handle each line or row on its own
      </label>
      {list.map((s, i) => (
        <div key={i} ref={shown && s.name === shown ? show : undefined} className={`space-y-1.5 rounded border bg-gray-50 p-2 ${shown && s.name === shown ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-200'}`}>
          <div className="flex gap-1.5">
            <NameInput label={`Specialist ${i + 1}`} value={s.name ?? ''} onChange={(name) => { if (!list.some((x) => x.name === name)) change(i, { name }); }} />
            <button type="button" onClick={() => set({ specialists: list.filter((_, j) => j !== i), ...(step.fallback === s.name ? { fallback: undefined } : {}) })} aria-label={`Remove specialist ${i + 1}`} className="text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
          </div>
          <Field label="Handles"><input value={s.description ?? ''} onChange={(e) => change(i, { description: e.target.value })} placeholder="Refunds, invoices and charges" className={INPUT_CLASS} /></Field>
          <Instructions rows={3} value={s.system_prompt} onChange={(v) => change(i, { system_prompt: v })} />
          <details className="text-xs"><summary className="cursor-pointer select-none text-gray-500 hover:text-gray-700">Let it look things up</summary>
            <div className="mt-1"><AgentLookups attributes={s} onChange={(c) => change(i, c)} /></div>
          </details>
        </div>
      ))}
      <button type="button" onClick={add} className={LINK}><Plus className="h-3.5 w-3.5" /> Add a specialist</button>
    </fieldset>
  );
}
