import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/** A page with nothing on it yet: what it is for and the one thing to do, instead of counters at zero and empty charts. */
export function EmptyPage({ icon: Icon, title, action, onAction, children }: { icon: LucideIcon; title: string; action: string; onAction: () => void; children: ReactNode }) {
  return (
    <div className="px-8 py-6">
      <div className="rounded-lg border border-gray-200 bg-white px-6 py-14 text-center">
        <Icon className="mx-auto mb-3 h-8 w-8 text-gray-400" aria-hidden />
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        <p className="mx-auto mt-1 max-w-md text-sm text-gray-600">{children}</p>
        <button onClick={onAction} className="mt-5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-accent">{action}</button>
      </div>
    </div>
  );
}
