import { useEffect } from 'react';
import { X } from 'lucide-react';
import { ComponentPalette } from './ComponentPalette';

const W = 320;
const H = 460;

/** What comes next, picked where a line was let go. */
export function AddStepHere({ x, y, title, onPick, onClose }: { x: number; y: number; title: string; onPick: (componentType: string) => void; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <>
      <div className="fixed inset-0 z-40" onMouseDown={onClose} />
      <div role="dialog" aria-label={title} className="fixed z-50 flex flex-col overflow-hidden rounded-lg border border-gray-200 bg-white shadow-xl"
        style={{ width: W, height: H, left: Math.max(8, Math.min(x, window.innerWidth - W - 8)), top: Math.max(8, Math.min(y - 40, window.innerHeight - H - 8)) }}>
        <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
          <h3 className="truncate text-sm font-semibold text-gray-900">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1"><ComponentPalette onComponentClick={onPick} dropped /></div>
      </div>
    </>
  );
}
