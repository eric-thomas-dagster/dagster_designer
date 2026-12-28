import { useState, type ReactNode } from 'react';
import { PanelLeft, PanelLeftClose, PanelRight, PanelRightClose } from 'lucide-react';

type Side = 'left' | 'right';

/** Whether a side panel is folded away, remembered on this computer. */
export function useFolded(key: string): [boolean, (folded: boolean) => void] {
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem(key) === '1'; } catch { return false; } });
  return [folded, (next) => {
    setFolded(next);
    try { localStorage.setItem(key, next ? '1' : '0'); } catch { /* it just isn't remembered */ }
  }];
}

/** In the top corner of a side panel. */
export function HidePanel({ side = 'left', onClick, className = '' }: { side?: Side; onClick: () => void; className?: string }) {
  const Icon = side === 'left' ? PanelLeftClose : PanelRightClose;
  return (
    <button type="button" onClick={onClick} title="Hide this panel" aria-label="Hide this panel" className={`flex-shrink-0 rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-gray-700 ${className}`}>
      <Icon className="h-4 w-4" />
    </button>
  );
}

/** The narrow strip a folded panel leaves behind. Its name stays on it, so it can be found again. */
export function FoldedPanel({ side = 'left', name, onClick }: { side?: Side; name: ReactNode; onClick: () => void }) {
  const Icon = side === 'left' ? PanelLeft : PanelRight;
  return (
    <button type="button" onClick={onClick} title="Show this panel" aria-label="Show this panel"
      className={`flex h-full w-9 flex-shrink-0 flex-col items-center gap-2 border-gray-200 bg-white pt-3 text-gray-400 hover:bg-gray-50 hover:text-gray-700 ${side === 'left' ? 'border-r' : 'border-l'}`}>
      <Icon className="h-4 w-4 flex-shrink-0" />
      <span className="text-xs font-medium [writing-mode:vertical-rl]">{name}</span>
    </button>
  );
}
