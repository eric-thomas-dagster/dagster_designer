import { pickable } from '@/lib/emailPreview';

/** A color: picked, or typed as a code. */
export function ColorField({ value, onChange, label, placeholder = '#4136d1', className = '' }: { value: string; onChange: (v: string) => void; label: string; placeholder?: string; className?: string }) {
  return (
    <span className="flex items-center gap-2">
      <input type="color" aria-label={`Pick: ${label}`} value={pickable(value, pickable(placeholder))} onChange={(e) => onChange(e.target.value)} className="h-9 w-11 flex-shrink-0 cursor-pointer rounded-md border border-gray-300 bg-white p-1" />
      <input type="text" aria-label={label} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className={className} />
    </span>
  );
}
