import { flowPicture, INPUT, readable, type Step } from '@/lib/agentFlow';

const W = 116;
const H = 38;
const COLUMN = W + 30;
const ROW = H + 10;

/** The steps from left to right, with a line from each to whatever reads it. Click one to open it. */
export function FlowPicture({ steps, open, onOpen }: { steps: Step[]; open: number | null; onOpen: (index: number) => void }) {
  const placed = flowPicture(steps);
  const at = new Map([[INPUT, { x: 0, y: 0 }], ...placed.map((p) => [p.id, { x: p.column * COLUMN, y: p.row * ROW }] as const)]);
  const width = Math.max(...[...at.values()].map((p) => p.x)) + W;
  const height = Math.max(...[...at.values()].map((p) => p.y)) + H;
  const box = 'absolute flex items-center rounded-md border px-2 text-left text-xs leading-tight';
  return (
    <div className="mb-3 overflow-x-auto rounded-md border border-gray-200 bg-gray-50 p-3" role="group" aria-label="How the steps fit together">
      <div className="relative" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden className="absolute inset-0 text-gray-400">
          {placed.flatMap((p) => p.reads.map((from) => {
            const [a, b] = [at.get(from)!, at.get(p.id)!];
            const [x1, y1, x2, y2] = [a.x + W, a.y + H / 2, b.x - 4, b.y + H / 2];
            // A line that skips a column turns in the last gap, so it doesn't look like it comes from a step in between.
            const turn = b.x - 15;
            return (
              <g key={`${from}>${p.id}`} fill="none" stroke="currentColor" strokeWidth={1.5}>
                <path d={`M${x1},${y1} H${turn - 6} C${turn},${y1} ${turn},${y2} ${turn + 6},${y2} H${x2}`} />
                <path d={`M${x2 - 4},${y2 - 4} L${x2},${y2} L${x2 - 4},${y2 + 4}`} />
              </g>
            );
          }))}
        </svg>
        <div className={`${box} border-gray-300 bg-gray-100 text-gray-600`} style={{ left: 0, top: 0, width: W, height: H }}>What goes in</div>
        {placed.map((p, i) => (
          <button key={p.id} type="button" onClick={() => onOpen(i)} title={readable(p.id)} style={{ left: at.get(p.id)!.x, top: at.get(p.id)!.y, width: W, height: H }}
            className={`${box} bg-white text-gray-900 hover:border-violet-400 ${open === i ? 'border-violet-500 ring-1 ring-violet-500' : 'border-gray-300'}`}>
            <span className="line-clamp-2 break-words">{readable(p.id)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
