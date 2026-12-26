import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Plug, Replace, Settings, Wrench } from 'lucide-react';
import { BaseEdge, getBezierPath, type EdgeProps, type NodeProps } from 'reactflow';
import { TAG, type Use, type UseList } from '@/lib/mapUses';

const VIOLET = '#7c3aed';
const LOOK = {
  tool: { Icon: Wrench, says: 'Can use', line: VIOLET, colors: 'border-violet-400 bg-violet-50 text-violet-800' },
  connection: { Icon: Plug, says: 'Uses', line: '#0d9488', colors: 'border-teal-500 bg-teal-50 text-teal-800' },
};
const DOTTED = { fill: 'none', strokeWidth: 1.75, strokeDasharray: '1 5', strokeLinecap: 'round' } as const;

/** A tag that was clicked, and where. */
export interface PickedUse { use: Use; on: string; x: number; y: number }

/** What a step uses, as tags under it with a line to each. `pointed`: the name the pointer is on, here or elsewhere on the map. */
export function MapUseList({ data }: NodeProps<UseList & { pointed: string | null; onPoint: (name: string | null) => void; onPick?: (picked: PickedUse) => void; /** Shows what one tag stands for, where nothing can be changed. */ onRest?: (picked: PickedUse) => void }>) {
  const drop = data.height - TAG;
  return (
    <div style={{ width: data.width, height: data.height }} className="relative cursor-default">
      <svg width={data.width} height={drop} className="absolute left-0 top-0 overflow-visible" aria-hidden>
        {data.uses.map(({ names, kind, x, width }) => {
          const to = x + width / 2;
          return <path key={kind + names[0]} d={`M${data.from},1 C${data.from},${drop * 0.7} ${to},${drop * 0.3} ${to},${drop}`} stroke={LOOK[kind].line} {...DOTTED} />;
        })}
      </svg>
      {data.uses.map((use) => {
        const { names, kind, through, label, x, width } = use;
        const { Icon, says, colors } = LOOK[kind];
        const lit = !!data.pointed && [...names, ...through].includes(data.pointed);
        return (
          <button type="button" key={kind + names[0]} disabled={!data.onPick && !use.rest} onClick={(e) => { e.stopPropagation(); (data.onPick ?? data.onRest)?.({ use, on: data.on, x: e.clientX, y: e.clientY }); }} style={{ left: x, top: drop, width, height: TAG }} title={`${says} ${names.join(', ')}${through.length ? `, which uses ${through.join(', ')}` : ''}`}
            onMouseEnter={() => data.onPoint(names.length === 1 ? names[0] : null)} onMouseLeave={() => data.onPoint(null)}
            className={`nodrag nopan absolute flex enabled:cursor-pointer enabled:hover:brightness-95 items-center justify-center gap-1 rounded-full border px-2 text-[11px] ${colors} ${lit ? 'ring-2 ring-current' : ''}`}>
            <Icon className="h-3 w-3 flex-shrink-0" aria-hidden /><span className="truncate">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Brings the setting that holds one of these connections into view once the step's form is open. The form can take a few seconds. */
export function showPicker(names: string[], tries = 40) {
  const picker = [...document.querySelectorAll('select')].find((s) => names.includes(s.value));
  if (!picker) { if (tries > 0) setTimeout(() => showPicker(names, tries - 1), 250); return; }
  for (let fold = picker.closest('details'); fold; fold = fold.parentElement?.closest('details') ?? null) fold.open = true;
  picker.scrollIntoView({ block: 'center' });
  picker.focus({ preventScroll: true });
}

/** What can be done with a tag: open the settings of what it names, or have the step use something else. */
export function MapUseMenu({ picked, canEdit, onEdit, onChoose, onClose }: {
  picked: PickedUse; canEdit: (name: string) => boolean; onEdit: (name: string) => void; /** Missing where the step can't be changed. */ onChoose?: () => void; onClose: () => void;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  const { use } = picked;
  const names = [...new Set([...use.names, ...use.through])].filter(canEdit);
  const item = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-gray-800 hover:bg-gray-100 focus:bg-gray-100 focus:outline-none';
  const left = Math.min(picked.x, window.innerWidth - 300);
  const top = Math.max(8, Math.min(picked.y + 8, window.innerHeight - 60 - 34 * (names.length + 1) - 24 * (use.rest?.length ?? 0)));
  return createPortal(
    <div className="fixed inset-0 z-50" onClick={onClose}>
      <div role="menu" style={{ left, top }} className="absolute max-h-80 w-72 overflow-y-auto rounded-lg border border-gray-200 bg-white p-1 shadow-lg" onClick={(e) => e.stopPropagation()}>
        {use.rest && (
          <ul aria-label="Also uses" className={`space-y-1 px-2 py-1.5 text-sm text-gray-800 ${names.length || onChoose ? 'border-b border-gray-100' : ''}`}>
            {use.rest.map((label) => <li key={label} className="flex items-center gap-2"><Plug className="h-3.5 w-3.5 flex-shrink-0 text-teal-700" aria-hidden /><span className="break-words">{label}</span></li>)}
          </ul>
        )}
        {names.map((name, i) => (
          <button key={name} type="button" role="menuitem" autoFocus={i === 0} onClick={() => { onClose(); onEdit(name); }} className={item}>
            <Settings className="h-4 w-4 flex-shrink-0 text-gray-500" aria-hidden /><span className="truncate">Open {name}</span>
          </button>
        ))}
        {onChoose && <button type="button" role="menuitem" autoFocus={!names.length} onClick={() => { onClose(); onChoose(); }} className={`${item} ${names.length ? 'border-t border-gray-100' : ''}`}>
          <Replace className="h-4 w-4 flex-shrink-0 text-gray-500" aria-hidden />{use.kind === 'tool' ? 'Change what this agent can use' : 'Use another one in this step'}
        </button>}
      </div>
    </div>,
    document.body,
  );
}

/** An agent can use this box. Runs from dot to dot like a dependency does, but dotted, as no data flows along it. */
export function MapUseLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge id={id} path={path} style={{ stroke: VIOLET, strokeWidth: 2, strokeDasharray: '1 6', strokeLinecap: 'round', ...style }} />;
}
