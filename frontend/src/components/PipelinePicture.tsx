import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, type Node, type NodeProps } from 'reactflow';
import { ScrollIsPan } from './ScrollIsPan';
import 'reactflow/dist/style.css';
import { Plus, X, Zap } from 'lucide-react';
import { BOX, drawPipeline, type PictureBox, type Project, type Shown } from '@/lib/pipelines';
import type { Frame } from '@/lib/jobTasks';

type Box = PictureBox & { onPick?: (key: string) => void; picked?: boolean };
const LOOK = { start: 'border-amber-300 bg-amber-50', task: 'border-primary/50 bg-white', step: 'border-primary/50 bg-white', near: 'border-dashed border-gray-300 bg-gray-50 opacity-70 hover:opacity-100' };
const DOT = { width: 1, height: 1, minWidth: 0, minHeight: 0, border: 0, background: 'transparent' };

function PictureBoxNode({ data: b }: NodeProps<Box>) {
  const say = b.kind === 'near' ? `Add ${b.title}` : b.kind === 'step' && b.onPick ? `Take out ${b.title}` : undefined;
  const body = (
    <>
      {b.kind === 'start' && <Zap className="h-4 w-4 flex-shrink-0 text-amber-600" aria-hidden />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-gray-900">{b.title}</span>
        {b.detail && <span className="block truncate text-[11px] text-gray-500">{b.detail}</span>}
      </span>
      {!!b.marks?.length && <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500" aria-hidden />}
      {say && (b.kind === 'near' ? <Plus className="h-3.5 w-3.5 flex-shrink-0 text-gray-500" aria-hidden /> : <X className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" aria-hidden />)}
    </>
  );
  const look = `flex items-center gap-2 rounded-md border px-2.5 text-left shadow-sm ${LOOK[b.kind]} ${b.picked ? 'ring-2 ring-primary' : ''}`;
  const about = [b.title, b.detail, ...(b.marks ?? [])].filter(Boolean).join(', ');
  return (
    <>
      <Handle type="target" position={Position.Left} style={DOT} isConnectable={false} />
      {b.kind === 'task' && b.onPick ? <button type="button" aria-pressed={!!b.picked} aria-label={about} title={about} onClick={() => b.onPick!(b.key!)} style={BOX} className={`${look} nopan hover:border-primary`}>{body}</button>
        : say ? <button type="button" aria-label={say} title={say} onClick={() => b.onPick!(b.key!)} style={BOX} className={`${look} nopan hover:border-primary`}>{body}</button>
        : <div title={about} style={BOX} className={look}>{body}</div>}
      <Handle type="source" position={Position.Right} style={DOT} isConnectable={false} />
    </>
  );
}
const FrameNode = ({ data: f }: NodeProps<Frame>) => (
  <div style={{ width: f.width, height: f.height }} className="rounded-lg border border-gray-300 bg-white/50 px-3 pt-1 text-[11px] font-medium text-gray-500">{f.title}</div>
);
const nodeTypes = { box: PictureBoxNode, frame: FrameNode };
const MARGIN = 20;

/** What starts a pipeline and the steps it runs, in order. With `onPick`, the steps right next to them are there too, to add with a click. */
export function PipelinePicture({ project, shown, onPick, tallest = 420 }: {
  project: Project; shown: Pick<Shown, 'starts' | 'keys'>; onPick?: (key: string) => void; tallest?: number;
}) {
  const drawn = JSON.stringify([shown.starts, shown.keys]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `drawn` says when `shown` really changed
  const { boxes, lines } = useMemo(() => drawPipeline(project, shown, !!onPick), [project, drawn, !!onPick]);
  return <BoxesAndLines boxes={boxes} lines={lines} onPick={onPick} tallest={tallest} label="What starts it and what it runs" />;
}

/** Boxes with lines between them, as wide as there is room. */
export function BoxesAndLines({ boxes, lines, frames = [], onPick, picked, tallest = 420, label }: {
  boxes: PictureBox[]; lines: Array<{ source: string; target: string; near: boolean }>; frames?: Frame[]; onPick?: (key: string) => void; picked?: string | null; tallest?: number; label: string;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const el = frame.current!;
    // A change as small as a scroll bar is let go, or the height and the scroll bar would keep changing each other.
    const measure = () => setRoom((was) => (Math.abs(el.clientWidth - was) <= MARGIN ? was : el.clientWidth));
    const see = new ResizeObserver(measure);
    see.observe(el);
    measure();
    return () => see.disconnect();
  }, []);
  const all = [...boxes.map((b) => ({ ...BOX, x: b.x, y: b.y })), ...frames];
  const across = all.length ? Math.max(...all.map((b) => b.x + b.width)) - Math.min(...all.map((b) => b.x)) : 1;
  const down = all.length ? Math.max(...all.map((b) => b.y + b.height)) - Math.min(...all.map((b) => b.y)) : 1;
  const zoom = Math.max(0.5, Math.min(1, (room - 2 * MARGIN) / across));
  const height = Math.max(110, Math.min(tallest, down * zoom + 2 * MARGIN));
  // React Flow turns clicks off on boxes that can't be moved or selected, so they are turned back on here.
  const nodes: Node<Box | Frame>[] = [
    ...frames.map((f) => ({ id: f.id, type: 'frame', position: { x: f.x, y: f.y }, width: f.width, height: f.height, zIndex: -1, data: f })),
    ...boxes.map((b) => ({ id: b.id, type: 'box', position: { x: b.x, y: b.y }, ...BOX, style: { pointerEvents: 'all' as const }, data: { ...b, onPick, picked: !!picked && b.key === picked } })),
  ];
  const edges = lines.map((l) => ({ id: `${l.source}>${l.target}`, source: l.source, target: l.target,
    style: { stroke: l.source.startsWith('start:') ? '#d97706' : '#94a3b8', strokeWidth: 1.5, ...(l.near && { strokeDasharray: '4 4', opacity: 0.6 }) } }));
  const cut = across * zoom > room || down * zoom + 2 * MARGIN > tallest;
  return (
    <div ref={frame} role="group" aria-label={label} className="overflow-hidden rounded-md border border-gray-200 bg-gray-50" style={{ height }}>
      {room > 0 && (
        <ReactFlowProvider>
          <ReactFlow key={`${Math.round(room)}:${boxes.map((b) => b.id).join('|')}`} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.06, maxZoom: 1, minZoom: 0.5 }}
            minZoom={0.2} maxZoom={1.5} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} deleteKeyCode={null}
            zoomOnScroll={false} zoomOnDoubleClick={false} preventScrolling={false} proOptions={{ hideAttribution: true }}><ScrollIsPan />
            <Background gap={16} size={1} color="#e5e7eb" />
            {cut && <Controls position="top-right" showInteractive={false} />}
          </ReactFlow>
        </ReactFlowProvider>
      )}
    </div>
  );
}
