import { FolderOpen } from 'lucide-react';
import { pickDirectory, pickFile } from '@/services/tauri';

/**
 * "Browse…" beside a plain text path input, not instead of it: several of these fields also take a pattern or a cloud address
 * ("s3://..."), so picking only fills in a file or folder on this computer and the text stays editable.
 */
export function PathPickerButton({
  mode,
  title,
  filters,
  value,
  onPicked,
  label = 'Browse…',
}: {
  mode: 'file' | 'directory';
  title?: string;
  filters?: { name: string; extensions: string[] }[];
  /** What the input holds now: where to begin looking. */
  value?: string;
  onPicked: (path: string) => void;
  label?: string;
}) {
  const handleClick = async () => {
    const picked = mode === 'directory' ? await pickDirectory(title, value) : await pickFile({ title, filters, startAt: value });
    if (picked) onPicked(picked);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      title={mode === 'directory' ? 'Choose a folder on this computer' : 'Choose a file on this computer'}
      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 flex-shrink-0"
    >
      <FolderOpen className="w-3.5 h-3.5" />
      {label}
    </button>
  );
}
