import type { ReactNode } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { lookupTerm } from '@/lib/glossary';
import { useSimpleMode } from '@/hooks/useSimpleMode';

interface TermProps {
  /** Glossary key or displayed word, e.g. "asset", "partition", "Asset check". */
  name: string;
  /** What to show. Defaults to the glossary's own word for the term. */
  children?: ReactNode;
  /** Put the tooltip on the single child element (a button, say) instead of wrapping it in an underlined word. */
  asChild?: boolean;
  side?: 'top' | 'right' | 'bottom' | 'left';
  className?: string;
}

/** A Dagster word with a plain-words explanation on hover or keyboard focus. Unknown names just render the children. */
export function Term({ name, children, asChild, side = 'top', className }: TermProps) {
  const entry = lookupTerm(name);
  const content = children ?? entry?.term ?? name;
  if (!entry) return <>{content}</>;
  return (
    <Tooltip.Provider delayDuration={250}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          {asChild ? (
            content
          ) : (
            <span
              tabIndex={0}
              className={`underline decoration-dotted decoration-gray-400 underline-offset-2 cursor-help focus:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded-sm ${className ?? ''}`}
            >
              {content}
            </span>
          )}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side={side}
            sideOffset={6}
            className="max-w-xs px-3 py-2 rounded-md bg-gray-900 text-white text-xs leading-snug shadow-lg z-[100] select-none"
          >
            <span className="block font-semibold mb-0.5">{entry.term}</span>
            {entry.plain}
            <Tooltip.Arrow className="fill-gray-900" width={8} height={4} />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/** A Dagster word shown as its plain equivalent in Simple mode (Materialize becomes Run, and so on). */
export function Plain({ text }: { text: string }) {
  const { t } = useSimpleMode();
  return <>{t(text)}</>;
}
