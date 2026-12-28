import { ArrowLeft } from 'lucide-react';

/**
 * The one way back in the app. On a page it names where it goes ("Runs", "All templates") and sits at the top left;
 * between the steps of a form it says "Back". `inFooter` matches the size of the buttons next to it there.
 */
export function BackButton({ to = 'Back', title, onClick, disabled, inFooter }: {
  to?: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  inFooter?: boolean;
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title}
      className={`inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50 ${inFooter ? 'px-3 py-1.5 text-sm' : 'px-2.5 py-1.5 text-xs'}`}>
      <ArrowLeft className="h-3.5 w-3.5" aria-hidden /> {to}
    </button>
  );
}
