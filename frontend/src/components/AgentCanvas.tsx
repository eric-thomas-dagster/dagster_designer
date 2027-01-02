import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Background, BaseEdge, Controls, EdgeLabelRenderer, getBezierPath, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow, useUpdateNodeInternals,
  type Edge, type EdgeProps, type Node, type NodeChange, type NodeProps,
} from 'reactflow';
import { ScrollIsPan } from './ScrollIsPan';
import 'reactflow/dist/style.css';
import { AlertCircle, Database, LayoutGrid, Loader2, LogIn, MessageSquare, Play, Plug, Plus, Repeat, Trash2, Undo2, Wrench, X, Zap } from 'lucide-react';
import { useLiveAgent } from '@/lib/liveAgent';
import { NewOnPlus } from '@/lib/livePlace';
import { useChannelNames } from '@/hooks/useChannelNames';
import { useProjectStore } from '@/hooks/useProject';
import { addSpecialist, canUseTools, giveSpecialist, giveTool, insertStep, isSaved, joinSteps, partSteps, saveResult, takeTool, topToBottom, usesOn, plainName, drawnLast, type StepTool } from '@/lib/agentCanvas';
import { useStepKey } from '../hooks/useStepKey';
import { branchesOf, branchName, flowProblem, INPUT, linesOf, mainLines, readable, readsFrom, removeFlowStep, settleBranches, stepAdvice, loopOf, STEP_KINDS, stepLabel, stepsOf, type Step } from '@/lib/agentFlow';
import { lookupsIn, prefixOf, RUNS, toolSettings } from '@/lib/agentLookups';
import { EVENTS, eventOf, fromTeams } from '@/lib/agentTriggers';
import { fromSlack, openSlack, readsSlack, replyWith, settleReply, slackProblem, withoutOutputs } from '@/lib/agentSlack';
import { layoutLeftToRight, nearestClearSpot } from '@/lib/graphLayout';
import { pieceName, type Piece } from '@/lib/agentPalette';
import { TAG, tagWidth } from '@/lib/mapUses';
import { FoldedPanel, HidePanel, useFolded } from './SidePanel';
import { BackButton } from './BackButton';
import { FlowInput, FlowModel, StepFields } from './AgentFlowEditor';
import { AgentPalette } from './AgentPalette';
import { givenTo, useLastRun, whenItRan } from './AgentLook';
import { StepPreview } from './StepPreview';
import { AgentTryPanel, TryMark } from './AgentTry';
import type { Trying } from '@/lib/agentTry';
import type { AgentTry } from '@/services/api';
import { useLookupTool } from './AgentLookups';
import { outputName, postedStep, sendsOf } from '@/lib/agentSends';
import { SendTo, useSlackConnection, withReply, withSource } from './AgentSlack';
import { AddAgentTools, useAgentTools } from './AgentTools';
import { confirmDialog } from './Notifications';
import { leaveForm, usePageSpot, useWayOut } from '@/lib/drawingPage';

type Settings = Record<string, any>;
interface Spot { x: number; y: number }

const W = 190;
const COLUMNS = 56;
const H = 74;
/** Each way on, listed under the step. */
const ROW = 24;
/** What a step lists to choose between, with its own details for each. */
const rowsOf = (s: Step): string[] => (s.op === 'route' ? (s.specialists ?? []).map((x: Settings) => String(x.name ?? '')) : branchesOf(s));
/** In a drawing that's only looked at, there's no row to add a specialist with. */
const heightOf = (s?: Step, looking = false) => H + (s ? ROW * (rowsOf(s).length + (s.op === 'route' && !looking ? 1 : 0)) : 0);
const outlet = (branch: string) => `only:${branch}`;
/** The lines from a step down to what it can use, and the space between those. */
const DROP = 22;
const GAP = 4;
const VIOLET = '#7c3aed';
/** Connections, as on the map. */
const TEAL = '#0d9488';

const INPUT_WORDS: Record<string, (s: Settings) => string> = {
  asked: () => 'Typed in when it’s run',
  event: (s) => { const f = EVENTS[s.event]?.fields.find((x) => x.required) ?? EVENTS[s.event]?.fields[0]; const v = f && [s.settings?.[f.name] ?? []].flat().join(', '); return v ? `${f.label}: ${v}` : f?.required ? `Which ${f.label.toLowerCase()}?` : 'Every one'; },
  slack: (s) => (s.channels?.length ? `${s.listens === 'all' ? 'Every message' : 'Whoever mentions it'} in ${s.channels.join(', ')}` : 'Which channel?'),
  literal: (s) => String(s.text ?? ''), upstream_asset: (s) => s.upstream_asset_key, file: (s) => s.path, url: (s) => s.url,
};

/** The box where the answer goes to Slack. Not a step: no step can be called this. */
const REPLY = 'slack:reply';

const linesIn = (steps: Step[], posted?: string) =>
  [...linesOf(steps), ...(steps.some((s) => s.id === posted) ? [{ id: `${posted}>${REPLY}`, from: posted!, to: REPLY, branch: undefined }] : [])];
const outletOf = (steps: Step[], l: { from: string; branch?: string }) =>
  (l.branch !== undefined && branchesOf(steps.find((s) => s.id === l.from)).includes(l.branch) ? outlet(l.branch) : null);

/** Every box in its own place, so that lines don't cross a box and rarely each other. */
function tidySpots(steps: Step[], tools: Map<string, StepTool[]>, posted: string | undefined, looking = false, lines = linesIn(steps, posted)): Map<string, Spot> {
  const widest = Math.max(0, ...[...tools.values()].map((t) => rowWidth(t)));
  const more = new Map(steps.map((s) => [s.id, heightOf(s, looking) - H]));
  // As much room above a tall box as its list takes below: that keeps the top parts, which the lines go to, level.
  // On a page there's less room, so there a tall box takes only its own.
  const above = looking ? 0 : 1;
  const order = [...topToBottom(steps, rowsOf), ...(posted !== undefined ? [REPLY] : [])];
  const tidy = layoutLeftToRight(order.map((id) => ({ id, width: W, height: H + (1 + above) * (more.get(id) ?? 0), group: 'agent' })), drawnLast(lines, order), {
    below: widest ? DROP + TAG : 0, between: widest ? widest - W + 24 : 0,
  }, COLUMNS);
  for (const [id, at] of tidy) tidy.set(id, { x: at.x, y: at.y + above * (more.get(id) ?? 0) });
  return tidy;
}

const inputData = (attributes: Settings, empty = 'Nothing yet') => {
  const source = attributes.source ?? {};
  const words = INPUT_WORDS[source.kind ?? 'literal'];
  return { starts: fromSlack(attributes) ? 'A Slack message' : eventOf(attributes)?.box, slack: fromSlack(attributes) || fromTeams(attributes), text: words ? words(source) || empty : readable(source.kind) };
};
const replyData = (attributes: Settings) => {
  const s = sendsOf(attributes), reply = attributes.slack_reply;
  const where = [...(reply ? [fromSlack(attributes) ? 'Under the message that asked' : reply.channel || 'Which channel?'] : []), ...(s?.teams ? [s.teams.connection || 'Which Teams channel?'] : []), ...(s?.email ? [s.email.to || 'To whom?'] : [])];
  return { name: outputName(attributes, fromSlack(attributes)), text: where.join(' · ') || 'Where to?' };
};

/** Around a drawing that's only looked at. More than a scroll bar is wide. */
const MARGIN = 24;

/** The same drawing, only to look at, with only the lines to follow; pointing at a step, or picking it, lights up its own. */
export function AgentDrawing({ attributes: saved, picked, onPick, tried, small = false }: { /** In a list, where it is only to recognise the agent by. */ small?: boolean; attributes: Settings; picked?: string | null; onPick?: (id: string) => void; /** How each step did, marked on its box. */ tried?: AgentTry['steps'] }) {
  const components = useProjectStore((s) => s.currentProject?.components);
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  const [at, setAt] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = frame.current!;
    // Its height follows its width, so it can make the page's scroll bar come and go, which changes the width again. A change as
    // small as a scroll bar is left to the margin, or the two would go on forever.
    const measure = () => setRoom((was) => (Math.abs(el.clientWidth - was) <= MARGIN ? was : el.clientWidth));
    const see = new ResizeObserver(measure);
    see.observe(el);
    measure();
    return () => see.disconnect();
  }, []);
  const opened = useMemo(() => openSlack(components ?? [], saved), [components, saved]);
  const named = useChannelNames(opened), names = JSON.stringify([named.source?.channels, named.slack_reply?.channel]);
  const { nodes, edges, width, height } = useMemo(() => {
    const attributes = opened;
    const steps = stepsOf(attributes);
    const posted = postedStep(attributes);
    const tools = new Map(steps.map((s) => [s.id, usesOn(components ?? [], attributes, s)]));
    const all = linesIn(steps, posted);
    const main = mainLines(all);
    const spots = tidySpots(steps, tools, posted, true, main);
    const nodes: Node[] = [...spots].map(([id, position]) => {
      const step = steps.find((s) => s.id === id);
      const plain = { picked: false, lit: false, looking: true };
      return { id, position, type: step ? 'step' : id === REPLY ? 'goesOut' : 'goesIn', width: W, height: heightOf(step, true),
        data: step ? { ...plain, step, used: all.filter((l) => l.from === id).map((l) => outletOf(steps, l)), tools: tools.get(id) ?? [], advice: null, saved: null, tried: tried?.[id]?.state } : { ...plain, ...(id === REPLY ? replyData(named) : inputData(named, '')) } };
    });
    const edges: Edge[] = main.map((l) => ({ id: l.id, source: l.from, target: l.to, sourceHandle: outletOf(steps, l), type: 'line' }));
    const below = (id: string) => (tools.get(id)?.length ? DROP + TAG : 0);
    return { nodes, edges, width: Math.max(...nodes.map((n) => n.position.x)) + W - Math.min(...nodes.map((n) => n.position.x)),
      height: Math.max(...nodes.map((n) => n.position.y + n.height! + below(n.id))) - Math.min(...nodes.map((n) => n.position.y)) };
  }, [opened, names, components, tried]);
  const own = (e: Edge) => [at, picked].some((id) => id && (e.source === id || e.target === id));
  const shown = edges.map((e) => ({ ...e, selected: own(e), zIndex: own(e) ? 1 : 0 }));
  const boxes = useMemo(() => (picked ? nodes.map((n) => (n.id === picked ? { ...n, data: { ...n.data, picked: true } } : n)) : nodes), [nodes, picked]);
  const zoom = Math.max(0.45, Math.min(small ? 0.7 : 1, (room - 2 * MARGIN) / width));
  return (
    <div>
    <div ref={frame} role="group" aria-label="How the steps fit together" className="overflow-hidden rounded-md border border-gray-200 bg-gray-50" style={{ height: height * zoom + 2 * MARGIN }}>
      {room > 0 && (
        <ReactFlowProvider>
          {/* A new width is a new drawing: it fits itself once. */}
          <ReactFlow key={`${Math.round(room)}:${nodes.length}`} nodes={boxes} edges={shown} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodeMouseEnter={(_, n) => setAt(n.id)} onNodeMouseLeave={() => setAt(null)} defaultViewport={{ x: MARGIN - Math.min(...nodes.map((n) => n.position.x)) * zoom, y: MARGIN - Math.min(...nodes.map((n) => n.position.y)) * zoom, zoom }}
            minZoom={0.3} maxZoom={1.5} nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null} zoomOnScroll={false} zoomOnDoubleClick={false} preventScrolling={false}
            onNodeClick={onPick && ((_, n) => { if (n.id !== REPLY) onPick(n.id); })}><ScrollIsPan /></ReactFlow>
        </ReactFlowProvider>
      )}
    </div>
    </div>
  );
}

/** Where it would go: onto a step, between two, or in the open, reading the nearest step to its left. */
type Target = { step: string; branch?: string } | { from: string; to: string; branch?: string } | { near: string; at: Spot };

/** An agent as a drawing, on the whole page beside the menu. Steps are dragged in and joined, and what they can use is dropped onto them. It changes the same settings as the form. */
export function AgentCanvas({ unsaved, ...props }: { trying: Trying; attributes: Settings; onChange: (next: Settings) => void; onClose: () => void; action?: ReactNode; /** Whether leaving loses something. */ unsaved: () => boolean }) {
  const spot = usePageSpot();
  const mayLeave = async () => !unsaved() || confirmDialog(props.action ? 'This agent isn’t in your project yet. If you leave now, what you drew is lost.' : 'Your changes to this agent aren’t saved yet. If you leave now, they are lost.', { title: 'Leave this agent?', confirmLabel: 'Leave', cancelLabel: 'Keep drawing', destructive: true });
  useWayOut(mayLeave);
  // A new agent goes back to the page it was started from, a saved one to its form, which keeps the changes.
  const back = async () => { if (!props.action) props.onClose(); else if (await mayLeave()) leaveForm(); };
  // In the page's body, so a dialog around it can't clip it. Its clicks and keys are its own.
  const own = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return createPortal(
    <div role="dialog" aria-label="Agent canvas" style={spot} className="fixed bottom-0 right-0 z-[55] flex flex-col bg-white" onClick={own} onKeyDown={own} onMouseDown={own} onPointerDown={own}>
      <ReactFlowProvider><Canvas {...props} onBack={back} /></ReactFlowProvider>
    </div>,
    document.body,
  );
}

const nodeTypes = { goesIn: InputBox, step: StepBox, goesOut: ReplyBox };
const edgeTypes = { line: Line };

function Canvas({ attributes, onChange, onClose, onBack, action, trying }: { onBack: () => void; trying: Trying; attributes: Settings; onChange: (next: Settings) => void; onClose: () => void; action?: ReactNode }) {
  const project = useProjectStore((s) => s.currentProject);
  const components = useMemo(() => project?.components ?? [], [project?.components]);
  const { data: registered } = useAgentTools(project);
  const live = useLiveAgent(), isNew = useContext(NewOnPlus);
  const fixed = !isNew && live;
  const { busy, problem: toolProblem, setProblem: setToolProblem, setUp } = useLookupTool();
  const flow = useReactFlow();
  const slack = useSlackConnection();
  const steps = stepsOf(attributes), named = useChannelNames(attributes);
  /** A step, INPUT, or a line as "from>to". */
  const [picked, setPicked] = useState<string | null>(null);
  /** The specialist picked in that step. */
  const [who, setWho] = useState<string>();
  const [note, setNote] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [testing, setTesting] = useState(false);
  /** The step whose preview was closed: it stays closed until another is picked. */
  const [closed, setClosed] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ piece: Piece; x: number; y: number; target: Target | null } | null>(null);
  /** Null while the canvas keeps itself tidy; where everything is, once a box was moved by hand. */
  const [hand, setHand] = useState<Record<string, Spot> | null>(null);
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});

  // Setting up a tool takes a while, and what was changed meanwhile has to stay.
  const latest = useRef(attributes);
  latest.current = attributes;
  const past = useRef<{ settings: Settings; at: number }[]>([]);
  const change = (wanted: Settings) => {
    const next = settleReply(settleBranches(wanted, latest.current), latest.current);
    const [was, now] = [stepsOf(latest.current), stepsOf(next)];
    // Typing counts as one change until there's a pause.
    const last = past.current[past.current.length - 1];
    const typing = was.length === now.length && was.every((s, i) => s.id === now[i].id && s.op === now[i].op && String(readsFrom(s)) === String(readsFrom(now[i])));
    if (typing && last && Date.now() - last.at < 1000) last.at = Date.now();
    else past.current.push({ settings: latest.current, at: typing ? Date.now() : 0 });
    // A new name keeps its place.
    const renamed = was.length === now.length ? was.findIndex((s, i) => s.id !== now[i].id && !now.some((n) => n.id === s.id)) : -1;
    if (renamed >= 0) {
      const [from, to] = [was[renamed].id, now[renamed].id];
      setHand((h) => (h?.[from] ? { ...h, [to]: h[from] } : h));
      setPicked((p) => (p === from ? to : p));
    }
    setNote(null);
    latest.current = next;
    onChange(next);
  };
  const undo = () => {
    const last = past.current.pop();
    if (!last) return;
    setNote(null);
    latest.current = last.settings;
    onChange(last.settings);
  };

  // ── Where everything is ──
  const tools = useMemo(() => new Map(stepsOf(attributes).map((s) => [s.id, usesOn(components, attributes, s)])), [attributes, components]);
  const posted = postedStep(attributes);
  const boxes = [INPUT, ...steps.map((s) => s.id), ...(posted !== undefined ? [REPLY] : [])];
  const lines = linesIn(steps, posted);
  // Without the ones that only skip ahead to where others lead anyway: what a step reads in all is in its settings.
  const main = mainLines(lines);
  const shape = JSON.stringify([posted, steps.map((s) => [s.id, heightOf(s)]), lines.map((l) => [l.id, l.branch]), [...tools.values()].map((t) => t.map((x) => x.name))]);
  const spots = useMemo(() => {
    const ids = boxes;
    const more = new Map(steps.map((s) => [s.id, heightOf(s) - H]));
    const tidy = tidySpots(steps, tools, posted, false, main);
    if (!hand) return tidy;
    const placed = new Map<string, Spot>();
    for (const id of ids) {
      const box = (at: Spot, name: string) => ({ id: name, x: at.x, y: at.y, width: W, height: H + (more.get(name) ?? 0) + (tools.get(name)?.length ? DROP + TAG : 0) });
      const before = placed.get(lines.find((l) => l.to === id)?.from ?? '');
      const at = hand[id] ?? (before ? { x: before.x + W + COLUMNS, y: before.y } : tidy.get(id)!);
      placed.set(id, hand[id] ? at : nearestClearSpot(box(at, id), [...placed].map(([k, v]) => box(v, k))) ?? at);
    }
    return placed;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, hand]);

  const fit = () => flow.fitView({ padding: 0.1, duration: 250, maxZoom: 1 });
  // A new box counts once its size is known.
  const measured = boxes.every((id) => sizes[id]);
  useEffect(() => {
    if (hand) return;
    const t = setTimeout(fit, 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, hand === null, measured]);

  // ── Adding ──
  const add = (piece: Piece, target: Target | null) => {
    if (busy) return;
    if (piece.kind === 'event') { change(withSource(latest.current, { kind: 'event', event: piece.event, settings: { ...EVENTS[piece.event].start } }, slack)); setPicked(INPUT); return; }
    if (piece.kind === 'slack') {
      if (piece.way === 'in') { change(withSource(latest.current, { kind: 'slack', connection: slack, channels: [], listens: 'mention' }, slack)); setPicked(INPUT); return; }
      const step = (target && 'step' in target ? steps.find((s) => s.id === target.step) : target && 'near' in target ? steps.find((s) => s.id === target.near) : undefined) ?? steps[steps.length - 1];
      change(slack || fromSlack(latest.current) ? withReply(latest.current, step.id, slack) : replyWith({ ...latest.current, sends: { step: step.id } }, step.id));
      setPicked(REPLY);
      return;
    }
    if (piece.kind === 'step' && target && 'to' in target && target.to === REPLY) {
      const { settings, id } = insertStep(latest.current, piece.op, target.from);
      change(replyWith(settings, id));
      setPicked(id);
      setWho(undefined);
      return;
    }
    if (piece.kind === 'step') {
      const from = !target ? steps[steps.length - 1]?.id ?? INPUT : 'step' in target ? target.step : 'near' in target ? target.near : target.from;
      const { settings, id } = insertStep(latest.current, piece.op, from, target && 'to' in target ? target.to : undefined, target && 'branch' in target ? target.branch : undefined);
      if (hand && target && 'near' in target) setHand({ ...hand, [id]: { x: target.at.x - W / 2, y: target.at.y - H / 2 } });
      change(settings);
      setPicked(id);
      setWho(undefined);
      return;
    }
    if (piece.kind === 'tool' && target && !('step' in target) && !('to' in target && target.to === REPLY)) {
      // A tool in the open, or on a line, is a step of its own.
      const { settings, id } = insertStep(latest.current, 'mcp_call', 'near' in target ? target.near : target.from, 'to' in target ? target.to : undefined, 'branch' in target ? target.branch : undefined);
      if (hand && 'near' in target) setHand({ ...hand, [id]: { x: target.at.x - W / 2, y: target.at.y - H / 2 } });
      change(giveTool(settings, id, piece.name));
      setPicked(id);
      setWho(undefined);
      return;
    }
    const step = target && 'step' in target ? steps.find((s) => s.id === target.step) : undefined;
    if (!step) return setNote(`Drop "${pieceName(piece)}" onto the step that should use it, or pick that step first and then click.`);
    const specialist = target && 'step' in target && step.op === 'route' ? target.branch : undefined;
    if (specialist) {
      setPicked(step.id);
      setWho(specialist);
      if (piece.kind === 'tool') return change(giveSpecialist(latest.current, step.id, specialist, piece.name, prefixOf(components, { server_resource_key: piece.name })));
      if (live) return change(giveSpecialist(latest.current, step.id, specialist, toolSettings([], piece.lookup).mcp_server_resource_key));
      return void setUp(piece.lookup, (tool) => change(giveSpecialist(latest.current, step.id, specialist, tool)));
    }
    if (!canUseTools(step)) {
      return setNote(step.op === 'route' ? 'Each specialist has its own. Drop it onto one of them.'
        : `"${readable(step.id)}" can't use tools. Put a "${STEP_KINDS.tool_use_loop.label}" step in front of it.`);
    }
    setPicked(step.id);
    if (piece.kind === 'tool') return change(giveTool(latest.current, step.id, piece.name, prefixOf(components, { server_resource_key: piece.name })));
    if (live) return change(giveTool(latest.current, step.id, toolSettings([], piece.lookup).mcp_server_resource_key));
    void setUp(piece.lookup, (tool) => change(giveTool(latest.current, step.id, tool)));
  };
  /** What a click on the list goes with: what's picked on the canvas. */
  const pickedTarget = (): Target | null => {
    if (!picked) return null;
    const line = lines.find((l) => l.id === picked);
    return line ? { from: line.from, to: line.to, branch: line.branch } : picked === REPLY ? null : { step: picked, branch: who };
  };

  const targetAt = (piece: Piece, x: number, y: number): Target | null => {
    const under = document.elementFromPoint(x, y);
    if (!under?.closest('[data-agent-canvas]')) return null;
    const step = under.closest('[data-canvas-step]')?.getAttribute('data-canvas-step');
    if (step) return { step, branch: under.closest('[data-canvas-way]')?.getAttribute('data-canvas-way') ?? undefined };
    if (piece.kind === 'lookup') return null;
    const line = main.find((l) => `rf__edge-${l.id}` === under.closest('.react-flow__edge')?.getAttribute('data-testid'));
    if (line) return { from: line.from, to: line.to, branch: line.branch };
    const at = flow.screenToFlowPosition({ x, y });
    const left = [...spots].filter(([id, s]) => id !== REPLY && s.x + W / 2 < at.x).map(([id, s]) => ({ id, far: Math.hypot(at.x - s.x - W, at.y - s.y - H / 2) }));
    return { near: left.sort((a, b) => a.far - b.far)[0]?.id ?? INPUT, at };
  };
  // Followed by hand: the desktop app takes the browser's own dragging for files dropped on it.
  const moved = useRef(false);
  const startDrag = (down: PointerEvent, piece: Piece) => {
    moved.current = false;
    if (down.button !== 0) return;
    const follow = (e: globalThis.PointerEvent) => {
      if (!moved.current && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
      moved.current = true;
      e.preventDefault();
      setDrag({ piece, x: e.clientX, y: e.clientY, target: targetAt(piece, e.clientX, e.clientY) });
    };
    const events = ['pointermove', 'pointerup', 'pointercancel'] as const;
    const end = (e: globalThis.PointerEvent) => {
      events.forEach((name) => window.removeEventListener(name, name === 'pointermove' ? follow : end));
      setDrag(null);
      if (e.type !== 'pointerup' || !moved.current) return;
      const onCanvas = !!document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-agent-canvas]');
      if (onCanvas) add(piece, targetAt(piece, e.clientX, e.clientY));
    };
    events.forEach((name) => window.addEventListener(name, name === 'pointermove' ? follow : end));
  };
  const button = (piece: Piece) => ({
    disabled: !!busy, onPointerDown: (e: PointerEvent) => startDrag(e, piece),
    // The click that ends a drag isn't one. A key press (no detail) always is.
    onClick: (e: { detail: number }) => { const dragged = moved.current && e.detail > 0; moved.current = false; if (!dragged) add(piece, pickedTarget()); },
  });

  // ── Taking away ──
  const removeStep = (id: string) => { if (steps.length > 1) { change(removeFlowStep(latest.current, id)); setPicked(null); } else setNote('An agent needs at least one step.'); };
  const noReply = () => { change(withoutOutputs(latest.current)); setPicked(null); };
  const cut = (from: string, to: string) => { if (to === REPLY) return noReply(); const next = partSteps(latest.current, from, to); if (next) { change(next); setPicked(null); } };
  const keys = (e: globalThis.KeyboardEvent) => {
    const at = e.target as HTMLElement;
    // Not while typing, nor behind a dialog this canvas opened.
    const over = [...document.querySelectorAll('.fixed.inset-0')].pop();
    if (over?.getAttribute('aria-label') !== 'Agent canvas' || at.closest('input, textarea, select, [contenteditable]')) return;
    // A dialog behind the canvas closes on Escape too.
    if (e.key === 'Escape') e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (e.key === 'Escape') setPicked(null);
    if ((e.key === 'Delete' || e.key === 'Backspace') && picked) {
      const line = lines.find((l) => l.id === picked);
      if (line) cut(line.from, line.to); else if (picked === REPLY) noReply(); else if (picked !== INPUT) removeStep(picked);
    }
  };
  const keysNow = useRef(keys);
  keysNow.current = keys;
  useEffect(() => {
    const listen = (e: globalThis.KeyboardEvent) => keysNow.current(e);
    // On the way down: the canvas keeps its keys from the page around it on the way up.
    window.addEventListener('keydown', listen, true);
    return () => window.removeEventListener('keydown', listen, true);
  }, []);

  // ── What each step said: in this try, or else the last time it really ran ──
  const last = useLastRun(project?.id, attributes, !(project as { is_dagster_plus?: boolean } | null)?.is_dagster_plus && components.some((c) => c.attributes?.asset_name_prefix === attributes.asset_name_prefix && !!attributes.asset_name_prefix));
  const tried = !!trying.result && Object.keys(trying.result.steps).length > 0;
  const answers = (tried ? trying.result!.steps : last?.steps) ?? {};
  // A step that was only just put there has said nothing yet: an empty panel would only cover the picture.
  const previews = !!picked && picked !== closed && (tried || !!last) && (picked === INPUT || steps.some((s) => s.id === picked && (tried || !!answers[s.id] || !isSaved(attributes, s.id))));
  // The panel takes part of the canvas. In a big agent the step it's about comes close enough to read, and closing it shows everything again.
  useEffect(() => {
    const t = setTimeout(() => {
      const spot = picked && spots.get(picked);
      if (previews && spot && flow.getZoom() < 0.6) void flow.setCenter(spot.x + W / 2, spot.y + H, { zoom: 0.75, duration: 400 });
      else if (!previews) fit();
    }, 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previews, testing, trying.busy, steps.length]);
  // A try that is done shows what came out of it: its last answer.
  const finished = testing && !trying.busy && trying.result?.state === 'done' ? trying.result : null;
  useEffect(() => {
    if (!finished) return;
    const end = [...stepsOf(latest.current)].reverse().find((s) => finished.steps[s.id]?.state === 'done' && finished.steps[s.id]?.text);
    if (end) setPicked((p) => (p && finished.steps[p] ? p : end.id));
  }, [finished]);
  useEffect(() => { if (picked !== closed) setClosed(null); }, [picked, closed]);

  // ── Drawing ──
  const over = drag?.target;
  const lit = over ? ('step' in over ? over.step : 'near' in over ? over.near : null) : null;
  const litWay = over && 'step' in over ? over.branch : undefined;
  const refused = !!drag && (drag.piece.kind === 'lookup' || drag.piece.kind === 'tool') && !!over && 'step' in over && !litWay && !steps.some((s) => s.id === over.step && canUseTools(s));
  const nodes: Node[] = boxes.map((id) => {
    const step = steps.find((s) => s.id === id);
    return {
      id, position: spots.get(id) ?? { x: 0, y: 0 }, type: step ? 'step' : id === REPLY ? 'goesOut' : 'goesIn', deletable: false, ...sizes[id],
      data: {
        picked: picked === id, lit: lit === id && (refused ? 'no' : 'yes'),
        ...(step ? {
          step, tools: tools.get(id) ?? [], advice: stepAdvice(step, steps), way: lit === id ? litWay : picked === id ? who : undefined,
          onWay: setWho, onAdd: () => { change(addSpecialist(latest.current, id)); setPicked(id); },
 saved: isSaved(attributes, id) ? `${attributes.asset_name_prefix || 'agent'}_${id}` : null,
          tried: answers[id]?.state,
          onTake: (t: StepTool) => change(takeTool(latest.current, id, t.tool!, prefixOf(components, { server_resource_key: t.tool }))),
        } : id === REPLY ? replyData(named) : inputData(named)),
      },
    };
  });
  const edges: Edge[] = main.map((l) => ({
    id: l.id, source: l.from, target: l.to, sourceHandle: outletOf(steps, l), type: 'line', deletable: false, interactionWidth: 36, selected: picked === l.id,
    data: { lit: !!over && 'to' in over && over.from === l.from && over.to === l.to, onCut: picked === l.id && (l.to === REPLY || partSteps(attributes, l.from, l.to)) ? () => cut(l.from, l.to) : undefined },
  }));
  const onNodesChange = (changes: NodeChange[]) => {
    const measured = changes.filter((c): c is NodeChange & { type: 'dimensions'; id: string; dimensions: { width: number; height: number } } => c.type === 'dimensions' && !!c.dimensions);
    if (measured.length) setSizes((s) => ({ ...s, ...Object.fromEntries(measured.map((c) => [c.id, { width: c.dimensions.width, height: c.dimensions.height }])) }));
    const went = changes.filter((c): c is NodeChange & { type: 'position'; id: string; position: Spot } => c.type === 'position' && !!c.position && !!c.dragging);
    if (went.length) setHand((h) => ({ ...(h ?? Object.fromEntries(spots)), ...Object.fromEntries(went.map((c) => [c.id, c.position])) }));
  };

  const [folded, setFolded] = useFolded('agentCanvas.settings.folded');
  const step = steps.find((s) => s.id === picked);
  const stepKey = useStepKey(step, steps);
  const problem = flowProblem(attributes) ?? slackProblem(attributes);
  const lookups = live ? (isNew && !registered?.servers.some((s) => s.name === toolSettings([], RUNS).mcp_server_resource_key) ? [RUNS] : []) : [...lookupsIn(components), RUNS];
  const said = note ?? toolProblem;

  return (
    <>
      <header className="flex items-center gap-2 border-b border-gray-200 px-4 py-2.5">
        <BackButton to={action ? 'Back' : 'Back to the form'} onClick={onBack} />
        <h2 className="mr-2 text-sm font-semibold text-gray-900">{readable(String(attributes.asset_name_prefix || 'New agent'))}</h2>
        <button type="button" onClick={undo} disabled={!past.current.length} className={HEAD}><Undo2 className="h-3.5 w-3.5" /> Undo</button>
        <button type="button" onClick={() => { setHand(null); fit(); }} className={HEAD}><LayoutGrid className="h-3.5 w-3.5" /> Tidy up</button>
        <span role="status" className="ml-auto truncate text-xs text-gray-500">{busy ? `Setting up "${busy}"…` : problem ? `Still to do: ${problem}` : 'Ready to run'}</span>
        {!live && <button type="button" onClick={() => setTesting(!testing)} aria-pressed={testing} disabled={!steps.length} className={`${HEAD} ${testing ? '!border-violet-400 !bg-violet-50 text-violet-800' : ''}`}>{trying.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5 text-violet-600" />} Try it</button>}
        {action && <button type="button" onClick={onClose} className={HEAD}>Use the form</button>}
        {action}
      </header>
      <div className={`flex min-h-0 flex-1 ${drag ? 'cursor-grabbing select-none' : ''}`}>
        <AgentPalette
          starts={fixed ? [] : [...(fromSlack(attributes) ? [] : [{ kind: 'slack' as const, way: 'in' as const, name: 'A Slack message' }]), ...Object.entries(EVENTS).filter(([id]) => attributes.source?.event !== id).map(([event, k]) => ({ kind: 'event' as const, event, name: k.label }))]}
          ends={fixed || posted !== undefined || fromTeams(attributes) ? [] : [{ kind: 'slack', way: 'out', name: fromSlack(attributes) ? 'Reply in Slack' : 'Send the answer' }]}
          answers={fromTeams(attributes) ? 'It answers in Teams, under the message.' : 'Pick that box to choose where.'}
          tools={[...lookups.map((lookup): Piece => ({ kind: 'lookup', lookup })), ...(registered?.servers ?? []).filter((s) => !readsSlack(components, s.name)).map((s): Piece => ({ kind: 'tool', name: s.name }))]}
          busy={busy} button={button} onAddTools={registered && !live ? () => setAdding(true) : undefined}
        />

        <div className="flex min-w-0 flex-1 flex-col">
        <div data-agent-canvas className="relative min-h-0 flex-1 bg-gray-50">
          <ReactFlow
            nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} deleteKeyCode={null} fitView fitViewOptions={{ padding: 0.1, maxZoom: 1 }} minZoom={0.15} maxZoom={1.5}
            onNodeClick={(e, n) => { setPicked(n.id); setWho((e.target as Element).closest('[data-canvas-way]')?.getAttribute('data-canvas-way') ?? undefined); }} onEdgeClick={(_, e) => setPicked(e.id)} onPaneClick={() => setPicked(null)}
            onConnect={(c) => {
              if (!c.source || !c.target) return;
              if (c.target === REPLY) return c.source === INPUT ? setNote('A step has to answer first.') : change(replyWith(latest.current, c.source));
              const next = joinSteps(latest.current, c.source, c.target, c.sourceHandle?.startsWith(outlet('')) ? c.sourceHandle.slice(outlet('').length) : undefined);
              if (typeof next === 'string') return setNote(next);
              change(next);
              setPicked(c.target);
              // A line that's pulled and then isn't there would look like it didn't work.
              const now = linesIn(stepsOf(latest.current), posted);
              if (!mainLines(now).some((l) => l.from === c.source && l.to === c.target)) setNote(`"${readable(c.target)}" reads that now. It gets no line of its own, because the other lines already lead there.`);
            }}
            connectionRadius={70} connectionLineStyle={{ stroke: VIOLET, strokeWidth: 2 }}
          ><ScrollIsPan />
            <Background gap={20} /><Controls showInteractive={false} fitViewOptions={{ padding: 0.1, maxZoom: 1 }} />
          </ReactFlow>
          {said && (
            <p role="alert" className="absolute top-4 left-1/2 flex max-w-lg -translate-x-1/2 items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 shadow">
              {said}<button type="button" aria-label="Close" onClick={() => { setNote(null); setToolProblem(null); }}><X className="h-3.5 w-3.5" /></button>
            </p>
          )}
        </div>
        {testing && (
          <div className={`flex-shrink-0 overflow-y-auto border-t border-gray-200 bg-white p-3 ${previews ? '' : 'max-h-[45%]'}`}>
            <button type="button" aria-label="Close" onClick={() => setTesting(false)} className="float-right -mt-1 ml-2 p-1 text-gray-400 hover:text-gray-600"><X className="h-4 w-4" /></button>
            <AgentTryPanel attributes={attributes} trying={trying} onUse={(s, more) => onChange({ ...attributes, ...more, steps: s })} brief={previews} onPick={(id) => { setPicked(id); setWho(undefined); }} />
          </div>
        )}
        {previews && (
          <StepPreview attributes={attributes} picked={picked!} answers={answers} input={givenTo(attributes, tried ? trying.typed : last?.input)} from={tried ? 'From this try' : whenItRan(last!)} onClose={() => setClosed(picked)}
            missing={(id) => (tried ? (trying.busy ? 'It’s not this step’s turn yet.' : 'This step didn’t run in this try.') : isSaved(attributes, id) ? 'This step didn’t run in the last run.'
              : <>This step’s answer isn’t saved when it runs. <button type="button" onClick={() => setTesting(true)} className="text-primary underline">Try it</button> to see what every step says.</>)} />
        )}
        </div>

        {folded ? <FoldedPanel side="right" name="Settings" onClick={() => setFolded(false)} /> : <aside aria-label="Settings" className="relative w-80 flex-shrink-0 space-y-4 overflow-y-auto border-l border-gray-200 p-4">
          <HidePanel side="right" className="absolute right-2 top-2" onClick={() => setFolded(true)} />
          {step ? (
            <div key={stepKey} className="space-y-3">
              <p className="text-xs text-gray-500"><b className="block text-sm font-semibold text-gray-900">{stepLabel(step.op)}</b>{STEP_KINDS[step.op]?.help}</p>
              <StepFields attributes={attributes} step={step} index={steps.indexOf(step)} onChange={change} specialist={who} />
              <label className="flex items-start gap-2 text-sm text-gray-800">
                <input type="checkbox" className="mt-1" checked={isSaved(attributes, step.id)} disabled={isSaved(attributes, step.id) && (attributes.outputs?.assets ?? []).length === 1} onChange={(e) => change(saveResult(latest.current, step.id, e.target.checked))} />
                <span>Save its result in the project<span className="block text-xs text-gray-500">So you can see it on the map and use it elsewhere. At least one step has to.</span></span>
              </label>
              {steps.length > 1 && <button type="button" onClick={() => removeStep(step.id)} className="inline-flex items-center gap-1 text-xs text-red-600 hover:underline"><Trash2 className="h-3.5 w-3.5" /> Remove this step</button>}
            </div>
          ) : picked === REPLY && posted !== undefined ? (
            <div className="space-y-3">
              <b className="block text-sm font-semibold text-gray-900">Where the answer goes</b>
              <SendTo attributes={attributes} onChange={change} keep />
              <button type="button" onClick={noReply} className="inline-flex items-center gap-1 text-xs text-red-600 hover:underline"><Trash2 className="h-3.5 w-3.5" /> Don't send it anywhere</button>
            </div>
          ) : (
            <>
              <FlowInput attributes={attributes} onChange={change} />
              <FlowModel attributes={attributes} onChange={change} />
              <p className="text-xs text-gray-500">Pick a step to say what it should do. Drag from the dot on its right to another step to pass its result on.</p>
            </>
          )}
        </aside>}
      </div>
      {drag && (
        <div style={{ left: drag.x + 10, top: drag.y + 10 }} className="pointer-events-none fixed z-[56] rounded-md border border-violet-500 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-900 shadow-lg">{pieceName(drag.piece)}</div>
      )}
      {adding && registered && project && (
        <AddAgentTools project={project} offered={registered.offered} servers={registered.servers} onClose={() => setAdding(false)}
          onAdded={(name) => { setAdding(false); const able = steps.filter(canUseTools); const to = step ? (canUseTools(step) ? step : undefined) : able.length === 1 ? able[0] : undefined; if (to) change(giveTool(latest.current, to.id, name)); }} />
      )}
    </>
  );
}

const HEAD = 'inline-flex flex-shrink-0 items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-40';
const DOT: CSSProperties = { top: H / 2, width: 12, height: 12, background: '#fff', border: `2px solid ${VIOLET}` };
const ring = (picked: boolean, lit: 'yes' | 'no' | false) => (lit === 'no' ? 'border-red-400 ring-2 ring-red-300' : lit ? 'border-violet-500 ring-2 ring-violet-400' : picked ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-300');

function ReplyBox({ data }: NodeProps<{ text: string; name: string; picked: boolean; lit: 'yes' | 'no' | false }>) {
  return (
    <div style={{ width: W, height: H }} className={`relative cursor-pointer rounded-lg border bg-emerald-50 px-3 py-2 ${ring(data.picked, data.lit)}`}>
      <Handle type="target" position={Position.Left} style={DOT} />
      <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900"><MessageSquare className="h-3.5 w-3.5 text-emerald-600" aria-hidden /> <span className="truncate">{data.name}</span></span>
      <span className="mt-0.5 line-clamp-2 break-words text-xs leading-tight text-gray-500">{data.text.split('{partition_key}').join('(the day)')}</span>
    </div>
  );
}

function InputBox({ data }: NodeProps<{ text: string; starts?: string; slack: boolean; picked: boolean; lit: 'yes' | 'no' | false }>) {
  return (
    <div data-canvas-step={INPUT} style={{ width: W, height: H }} className={`relative cursor-pointer rounded-lg border ${data.starts ? 'bg-emerald-50' : 'bg-gray-100'} px-3 py-2 ${ring(data.picked, data.lit)}`}>
      <span className="flex items-center gap-1.5 text-sm font-medium text-gray-900">{data.starts ? <>{data.slack ? <MessageSquare className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600" aria-hidden /> : <Zap className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600" aria-hidden />}<span className="truncate">{data.starts}</span></> : <><LogIn className="h-3.5 w-3.5 text-gray-500" aria-hidden /> What goes in</>}</span>
      <span className="mt-0.5 line-clamp-2 break-words text-xs leading-tight text-gray-500">{data.text.split('{partition_key}').join('(the day)')}</span>
      <Handle type="source" position={Position.Right} style={DOT} />
    </div>
  );
}

const labelWidth = (t: StepTool) => Math.min(180, tagWidth(t.name) + (t.tool ? 16 : 0));
const rowWidth = (tools: StepTool[]) => tools.reduce((sum, t) => sum + labelWidth(t) + GAP, tools.length ? -GAP : 0);

interface StepData {
  step: Step; picked: boolean; tools: StepTool[]; /** How it did in the last try. */ tried?: AgentTry['steps'][string]['state']; saved: string | null; lit: 'yes' | 'no' | false; advice: string | null;
  /** The way on that's picked, or being dropped on. */
  way?: string;
  /** Nothing can be changed. */
  looking?: boolean;
  /** Then only the ways on that lead somewhere have a dot. */
  used?: (string | null)[];
  onTake: (t: StepTool) => void; onAdd: () => void; onWay: (name: string) => void;
}

function StepBox({ id, data }: NodeProps<StepData>) {
  const { step, tools, saved } = data;
  const rows = rowsOf(step);
  const ways = branchesOf(step);
  const loop = loopOf(step);
  const height = heightOf(step, data.looking);
  // The dots of the ways on move and get other names without the box changing size.
  const moved = useUpdateNodeInternals();
  const dots = ways.join('\n');
  useEffect(() => moved(id), [id, dots, moved]);
  const total = rowWidth(tools);
  let x = (W - total) / 2;
  const row = tools.map((t) => { const at = x; const width = labelWidth(t); x += width + GAP; return { t, x: at, width }; });
  return (
    <div data-canvas-step={step.id} style={{ width: W, height }} className={`relative cursor-pointer rounded-lg border bg-white px-3 py-2 ${ring(data.picked, data.lit)} ${data.tried === 'running' ? 'shadow-[0_0_0_4px_rgba(139,92,246,0.25)]' : ''}`}>
      <Handle type="target" position={Position.Left} style={DOT} />
      {data.tried && <span className="absolute -right-2 -top-2 z-10 rounded-full border border-gray-200 bg-white p-0.5 shadow-sm"><TryMark state={data.tried} /></span>}
      <span className="block truncate text-sm font-medium text-gray-900" title={readable(step.id)}>{data.advice && <span title={data.advice}><AlertCircle className="mr-1 inline h-3.5 w-3.5 text-amber-600" aria-label={data.advice} /></span>}{readable(step.id)}</span>
      <span className="block truncate text-xs text-gray-500">{stepLabel(step.op)}</span>
      {(loop || saved) && (
        <span className="mt-0.5 flex items-center gap-1 text-[11px]">
          {saved && <span title={`Saved in the project as ${saved}`} className="flex min-w-0 flex-shrink-0 items-center gap-1 text-emerald-700"><Database className="h-3 w-3 flex-shrink-0" aria-label="Saved in the project" />{!loop && <span className="truncate">Saved in the project</span>}</span>}
          {loop && <span title={loop} className="flex min-w-0 items-center gap-1 text-violet-700"><Repeat className="h-3 w-3 flex-shrink-0" aria-hidden /><span className="truncate">{loop}</span></span>}
        </span>
      )}
      <Handle type="source" position={Position.Right} style={DOT} title={ways.length ? 'Whatever was picked' : undefined} />
      {rows.map((name, i) => (
        <div key={i} data-canvas-way={name || undefined} style={{ top: H - 1 + i * ROW, height: ROW }}
          className={`absolute inset-x-0 flex items-center gap-1 border-t border-gray-200 pl-3 pr-4 text-xs text-gray-700 ${name && data.way === name ? 'bg-violet-50 font-medium text-violet-900' : ''}`}>
          <span className="truncate">{name ? branchName(step, name) : 'No name yet'}</span>
          {step.op === 'route' && step.specialists[i]?.mcp_servers?.length > 0 && <Wrench className="h-3 w-3 flex-shrink-0 text-violet-600" aria-label="Can use tools" />}
          {ways.includes(name) && (!data.used || data.used.includes(outlet(name))) && <Handle id={outlet(name)} type="source" position={Position.Right} title={`Only for "${branchName(step, name)}"`} style={{ ...DOT, top: ROW / 2 }} />}
        </div>
      ))}
      {step.op === 'route' && !data.looking && (
        <button type="button" onClick={(e) => { e.stopPropagation(); data.onAdd(); }} style={{ top: H - 1 + rows.length * ROW, height: ROW }}
          className="nodrag absolute inset-x-0 flex items-center gap-1 border-t border-gray-200 pl-3 text-xs text-primary hover:underline"><Plus className="h-3 w-3" /> Add a specialist</button>
      )}
      <svg width={W} height={DROP} className="pointer-events-none absolute left-0 overflow-visible" style={{ top: height - 1 }} aria-hidden>
        {row.map(({ t, x: at, width }) => {
          const to = at + width / 2;
          return <path key={t.name} d={`M${W / 2},0 C${W / 2},${DROP * 0.7} ${to},${DROP * 0.3} ${to},${DROP}`} fill="none" stroke={t.connection ? TEAL : VIOLET} strokeWidth={t.connection ? 1.25 : 1.75} strokeDasharray={t.connection ? undefined : '1 5'} strokeLinecap="round" />;
        })}
      </svg>
      {row.map(({ t, x: at, width }) => (
        <span key={t.name} title={`${readable(step.id)} ${t.connection ? 'connects with' : 'can use'} ${t.name}`} style={{ left: at, top: height - 1 + DROP, width, height: TAG }}
          className={`absolute flex items-center justify-center gap-1 rounded-full border px-2 text-[11px] ${t.connection ? 'border-teal-400 bg-teal-50 text-teal-800' : 'border-violet-400 bg-violet-50 text-violet-800'}`}>
          {t.connection ? <Plug className="h-3 w-3 flex-shrink-0" aria-hidden /> : <Wrench className="h-3 w-3 flex-shrink-0" aria-hidden />}<span className="truncate">{plainName(t.name)}</span>
          {t.tool && !data.looking && <button type="button" aria-label={`Stop ${readable(step.id)} using ${t.name}`} onClick={(e) => { e.stopPropagation(); data.onTake(t); }} className="nodrag flex-shrink-0 text-violet-400 hover:text-violet-900"><X className="h-3 w-3" /></button>}
        </span>
      ))}
    </div>
  );
}

function Line({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, interactionWidth, data }: EdgeProps<{ lit: boolean; onCut?: () => void }>) {
  const [path, x, y] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const on = selected || data?.lit;
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={interactionWidth} style={{ stroke: on ? VIOLET : '#9ca3af', strokeWidth: data?.lit ? 4 : 2 }} />
      {data?.onCut && (
        <EdgeLabelRenderer>
          <button type="button" aria-label="Remove this line" title="Remove this line" onClick={data.onCut} style={{ transform: `translate(-50%, -50%) translate(${x}px,${y}px)`, pointerEvents: 'all' }}
            className="nodrag nopan absolute flex h-5 w-5 items-center justify-center rounded-full border border-violet-500 bg-white text-violet-700 hover:bg-violet-50"><X className="h-3 w-3" /></button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
