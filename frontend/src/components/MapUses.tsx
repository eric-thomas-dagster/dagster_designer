import { Plug, Wrench } from 'lucide-react';
import { BaseEdge, getBezierPath, type EdgeProps, type NodeProps } from 'reactflow';
import { ROW, type UseList } from '@/lib/mapUses';

const LOOK = {
  tool: { Icon: Wrench, says: 'Can use', color: 'text-violet-700' },
  connection: { Icon: Plug, says: 'Uses', color: 'text-teal-700' },
};

/** What a step uses, attached under it. `pointed`: the name the pointer is on, here or elsewhere on the map. */
export function MapUseList({ data }: NodeProps<UseList & { pointed: string | null; onPoint: (name: string | null) => void }>) {
  return (
    <ul style={{ width: data.width, height: data.height }} className="cursor-default overflow-hidden rounded-md border border-gray-300 bg-white text-[11px] text-gray-700">
      {data.uses.map(({ names, kind, through }) => {
        const { Icon, says, color } = LOOK[kind];
        const one = names.length === 1;
        const lit = !!data.pointed && [...names, ...through].includes(data.pointed);
        return (
          <li key={kind + names[0]} style={{ height: ROW }} title={`${says} ${names.join(', ')}${through.length ? `, which uses ${through.join(', ')}` : ''}`}
            onMouseEnter={() => data.onPoint(one ? names[0] : null)} onMouseLeave={() => data.onPoint(null)}
            className={`flex items-center gap-1.5 px-1.5 ${lit ? 'bg-indigo-100' : ''}`}>
            <Icon className={`h-3 w-3 flex-shrink-0 ${color}`} aria-hidden />
            <span className="truncate">{one ? <>{says} <b className="font-medium text-gray-900">{[names[0], ...through].join(' › ')}</b></> : `And ${names.length} more`}</span>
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
