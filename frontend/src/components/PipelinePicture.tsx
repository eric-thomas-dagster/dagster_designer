import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, type Node, type NodeProps } from 'reactflow';
import 'reactflow/dist/style.css';
import { Plus, X, Zap } from 'lucide-react';
import { BOX, drawPipeline, type PictureBox, type Project, type Shown } from '@/lib/pipelines';

type Box = PictureBox & { onPick?: (key: string) => void };
const LOOK = { start: 'border-amber-300 bg-amber-50', step: 'border-primary/50 bg-white', near: 'border-dashed border-gray-300 bg-gray-50 opacity-70 hover:opacity-100' };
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
      {say && (b.kind === 'near' ? <Plus className="h-3.5 w-3.5 flex-shrink-0 text-gray-500" aria-hidden /> : <X className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" aria-hidden />)}
    </>
  );
  const look = `flex items-center gap-2 rounded-md border px-2.5 text-left shadow-sm ${LOOK[b.kind]}`;
  return (
    <>
      <Handle type="target" position={Position.Left} style={DOT} isConnectable={false} />
      {say ? <button type="button" aria-label={say} title={say} onClick={() => b.onPick!(b.key!)} style={BOX} className={`${look} nopan hover:border-primary`}>{body}</button>
        : <div title={[b.title, b.detail].filter(Boolean).join(', ')} style={BOX} className={look}>{body}</div>}
      <Handle type="source" position={Position.Right} style={DOT} isConnectable={false} />
    </>
  );
}
const nodeTypes = { box: PictureBoxNode };
const MARGIN = 20;

/** What starts a pipeline and the steps it runs, in order. With `onPick`, the steps right next to them are there too, to add with a click. */
export function PipelinePicture({ project, shown, onPick, tallest = 420 }: {
  project: Project; shown: Pick<Shown, 'starts' | 'keys'>; onPick?: (key: string) => void; tallest?: number;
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
  const drawn = JSON.stringify([shown.starts, shown.keys]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `drawn` says when `shown` really changed
  const { boxes, lines } = useMemo(() => drawPipeline(project, shown, !!onPick), [project, drawn, !!onPick]);
  const across = boxes.length ? Math.max(...boxes.map((b) => b.x)) - Math.min(...boxes.map((b) => b.x)) + BOX.width : 1;
  const down = boxes.length ? Math.max(...boxes.map((b) => b.y)) - Math.min(...boxes.map((b) => b.y)) + BOX.height : 1;
  const zoom = Math.max(0.5, Math.min(1, (room - 2 * MARGIN) / across));
  const height = Math.max(110, Math.min(tallest, down * zoom + 2 * MARGIN));
  // React Flow turns clicks off on boxes that can't be moved or selected, so they are turned back on here.
  const nodes: Node<Box>[] = boxes.map((b) => ({ id: b.id, type: 'box', position: { x: b.x, y: b.y }, ...BOX, style: { pointerEvents: 'all' }, data: { ...b, onPick } }));
  const edges = lines.map((l) => ({ id: `${l.source}>${l.target}`, source: l.source, target: l.target,
    style: { stroke: l.source.startsWith('start:') ? '#d97706' : '#94a3b8', strokeWidth: 1.5, ...(l.near && { strokeDasharray: '4 4', opacity: 0.6 }) } }));
  const cut = across * zoom > room || down * zoom + 2 * MARGIN > tallest;
  return (
    <div ref={frame} role="group" aria-label="What starts it and what it runs" className="overflow-hidden rounded-md border border-gray-200 bg-gray-50" style={{ height }}>
      {room > 0 && (
        <ReactFlowProvider>
          <ReactFlow key={`${Math.round(room)}:${boxes.map((b) => b.id).join('|')}`} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.06, maxZoom: 1, minZoom: 0.5 }}
            minZoom={0.2} maxZoom={1.5} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} deleteKeyCode={null}
            zoomOnScroll={false} zoomOnDoubleClick={false} preventScrolling={false} proOptions={{ hideAttribution: true }}>
            <Background gap={16} size={1} color="#e5e7eb" />
            {cut && <Controls position="top-right" showInteractive={false} />}
          </ReactFlow>
        </ReactFlowProvider>
      )}
    </div>
  );
}
