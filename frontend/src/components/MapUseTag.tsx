import { Bot, Plug, Wrench } from 'lucide-react';
import type { NodeProps } from 'reactflow';
import type { UseTag } from '@/lib/mapUses';

const LOOK = {
  tool: { Icon: Wrench, says: 'Can use', colors: 'border-violet-400 bg-violet-50 text-violet-800' },
  connection: { Icon: Plug, says: 'Uses', colors: 'border-teal-500 bg-teal-50 text-teal-800' },
  agent: { Icon: Bot, says: 'Used by', colors: 'border-gray-300 bg-white text-gray-600' },
};
/** Half a step wide: only room for a name. */
const NARROW = 150;

/** One thing a step uses, or who uses it, attached under it. `lit`: the pointer is on something that goes with it. */
export function MapUseTag({ data }: NodeProps<UseTag & { lit: boolean }>) {
  const { Icon, says, colors } = LOOK[data.kind];
  const narrow = data.width < NARROW;
  const text = data.more ? `${data.more} more`
    : data.kind === 'agent' ? (narrow || data.names.length > 1 ? `${narrow ? '' : 'Used by '}${data.names.length} agent${data.names.length > 1 ? 's' : ''}` : `Used by ${data.names[0]}`)
    : narrow ? data.names[0] : [data.names[0], ...data.through].join(' › ');
  return (
    <div style={{ width: data.width, height: 21 }} title={`${says} ${data.names.join(', ')}${data.through.length ? `, which uses ${data.through.join(', ')}` : ''}`}
      className={`flex cursor-default items-center gap-1 rounded-md border px-1.5 text-[11px] ${colors} ${data.lit ? 'ring-2 ring-current' : ''}`}>
      <Icon className="h-3 w-3 flex-shrink-0" aria-hidden /><span className="truncate">{text}</span>
    </div>
  );
}
