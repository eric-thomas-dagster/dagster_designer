import { useState } from 'react';
import { splitHelp } from '@/lib/fieldHelp';

/** A setting's description: the first sentence, with the rest behind "More". */
export function FieldHelp({ text }: { text?: string }) {
  const [open, setOpen] = useState(false);
  const { start, rest } = splitHelp(text);
  if (!start) return null;
  return (
    <p className="my-1 text-xs leading-snug text-gray-500">
      {start}
      {rest && (open ? ` ${rest}` : /[.!?]$/.test(start) ? '' : '…')}
      {rest && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="ml-1 text-blue-600 hover:underline">{open ? 'Less' : 'More'}</button>
      )}
    </p>
  );
}
