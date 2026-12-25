import { Plug, Wrench } from 'lucide-react';
import { BaseEdge, getBezierPath, type EdgeProps, type NodeProps } from 'reactflow';
import { GAP, TAG, type UseList } from '@/lib/mapUses';

const LOOK = {
  tool: { Icon: Wrench, says: 'Can use', colors: 'border-violet-400 bg-violet-50 text-violet-800' },
  connection: { Icon: Plug, says: 'Uses', colors: 'border-teal-500 bg-teal-50 text-teal-800' },
};

/** What a step uses, as tags under it. `pointed`: the name the pointer is on, here or elsewhere on the map. */
export function MapUseList({ data }: NodeProps<UseList & { pointed: string | null; onPoint: (name: string | null) => void }>) {
  return (
    <ul style={{ width: data.width, height: data.height, gap: GAP }} className="flex cursor-default flex-wrap content-start">
      {data.uses.map(({ names, kind, through, label, width }) => {
        const { Icon, says, colors } = LOOK[kind];
        const lit = !!data.pointed && [...names, ...through].includes(data.pointed);
        return (
          <li key={kind + names[0]} style={{ height: TAG, maxWidth: width }} title={`${says} ${names.join(', ')}${through.length ? `, which uses ${through.join(', ')}` : ''}`}
            onMouseEnter={() => data.onPoint(names.length === 1 ? names[0] : null)} onMouseLeave={() => data.onPoint(null)}
            className={`flex items-center gap-1 rounded-full border px-2 text-[11px] ${colors} ${lit ? 'ring-2 ring-current' : ''}`}>
            <Icon className="h-3 w-3 flex-shrink-0" aria-hidden /><span className="truncate">{label}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** An agent can use this box. Runs from dot to dot like a dependency does, but dotted, as no data flows along it. */
export function MapUseLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge id={id} path={path} style={{ stroke: '#7c3aed', strokeWidth: 2, strokeDasharray: '1 6', strokeLinecap: 'round', ...style }} />;
}
