import { Plug, Wrench } from 'lucide-react';
import { BaseEdge, getBezierPath, type EdgeProps, type NodeProps } from 'reactflow';
import { TAG, type UseList } from '@/lib/mapUses';

const VIOLET = '#7c3aed';
const LOOK = {
  tool: { Icon: Wrench, says: 'Can use', line: VIOLET, colors: 'border-violet-400 bg-violet-50 text-violet-800' },
  connection: { Icon: Plug, says: 'Uses', line: '#0d9488', colors: 'border-teal-500 bg-teal-50 text-teal-800' },
};
const DOTTED = { fill: 'none', strokeWidth: 1.75, strokeDasharray: '1 5', strokeLinecap: 'round' } as const;

/** What a step uses, as tags under it with a line to each. `pointed`: the name the pointer is on, here or elsewhere on the map. */
export function MapUseList({ data }: NodeProps<UseList & { pointed: string | null; onPoint: (name: string | null) => void }>) {
  const drop = data.height - TAG;
  return (
    <div style={{ width: data.width, height: data.height }} className="relative cursor-default">
      <svg width={data.width} height={drop} className="absolute left-0 top-0 overflow-visible" aria-hidden>
        {data.uses.map(({ names, kind, x, width }) => {
          const to = x + width / 2;
          return <path key={kind + names[0]} d={`M${data.from},1 C${data.from},${drop * 0.7} ${to},${drop * 0.3} ${to},${drop}`} stroke={LOOK[kind].line} {...DOTTED} />;
        })}
      </svg>
      {data.uses.map(({ names, kind, through, label, x, width }) => {
        const { Icon, says, colors } = LOOK[kind];
        const lit = !!data.pointed && [...names, ...through].includes(data.pointed);
        return (
          <div key={kind + names[0]} style={{ left: x, top: drop, width, height: TAG }} title={`${says} ${names.join(', ')}${through.length ? `, which uses ${through.join(', ')}` : ''}`}
            onMouseEnter={() => data.onPoint(names.length === 1 ? names[0] : null)} onMouseLeave={() => data.onPoint(null)}
            className={`absolute flex items-center justify-center gap-1 rounded-full border px-2 text-[11px] ${colors} ${lit ? 'ring-2 ring-current' : ''}`}>
            <Icon className="h-3 w-3 flex-shrink-0" aria-hidden /><span className="truncate">{label}</span>
          </div>
        );
      })}
    </div>
  );
}

/** An agent can use this box. Runs from dot to dot like a dependency does, but dotted, as no data flows along it. */
export function MapUseLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge id={id} path={path} style={{ stroke: VIOLET, strokeWidth: 2, strokeDasharray: '1 6', strokeLinecap: 'round', ...style }} />;
}
