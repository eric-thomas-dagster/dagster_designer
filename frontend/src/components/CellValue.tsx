import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cellText, clock, hasMore, innerTable, isTimed } from '@/lib/cellText';

/** One value in a table of rows. What doesn't fit on one line (a long text, a list) opens when it is clicked. */
export function CellValue({ value, column, longText = true }: { value: unknown; column: string; /** false where text is selected with the mouse */ longText?: boolean }) {
  const [open, setOpen] = useState(false);
  if (value === null || value === undefined) return <span className="text-gray-400 italic">empty</span>;
  const text = cellText(value);
  if (!hasMore(value) || (typeof value === 'string' && !longText)) return <>{text}</>;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button type="button" title="Click to see all of it" className={`block max-w-xs truncate text-left hover:underline ${typeof value === 'string' ? '' : 'text-primary'}`}>{text}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/30" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[101] flex max-h-[80vh] w-[min(44rem,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
            <Dialog.Title className="text-sm font-semibold text-gray-900">{column}</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="overflow-auto p-4 text-sm text-gray-800"><Whole value={value} /></div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Whole({ value }: { value: unknown }) {
  if (isTimed(value)) {
    return (
      <ul className="space-y-1.5">
        {value.map((p, i) => (
          <li key={i} className="flex gap-3">
            <span className="w-12 flex-shrink-0 text-right tabular-nums text-gray-500">{clock(p.start_seconds)}</span>
            <span>{'speaker' in p && p.speaker ? <b className="font-medium">{cellText(p.speaker)}: </b> : null}{cellText(p.text)}</span>
          </li>
        ))}
      </ul>
    );
  }
  const table = innerTable(value);
  if (table) {
    return (
      <table className="min-w-full text-xs">
        <thead><tr>{table.columns.map((c) => <th key={c} className="border-b border-gray-200 px-2 py-1 text-left font-medium text-gray-700">{c}</th>)}</tr></thead>
        <tbody>{table.rows.map((r, i) => <tr key={i}>{table.columns.map((c) => <td key={c} className="border-b border-gray-100 px-2 py-1 align-top">{cellText(r[c])}</td>)}</tr>)}</tbody>
      </table>
    );
  }
  if (Array.isArray(value)) return <ul className="list-disc space-y-1 pl-5">{value.map((x, i) => <li key={i}>{cellText(x)}</li>)}</ul>;
  if (typeof value === 'object' && value) {
    return <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">{Object.entries(value).map(([k, v]) => <div key={k} className="contents"><dt className="text-gray-500">{k}</dt><dd>{cellText(v)}</dd></div>)}</dl>;
  }
  return <p className="whitespace-pre-wrap">{cellText(value)}</p>;
}
