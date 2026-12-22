import { FolderOpen, Info } from 'lucide-react';
import { isTauri, pickDirectory, pickFile } from '@/services/tauri';
import { LOCAL_FILE_NOTICE, fileFiltersFor, isLocalPath, pathFieldKind, type PathFieldKind } from '@/lib/pathFields';

const BROWSER_ONLY_TIP = 'Browsing works in the Dagster Designer desktop app. Here, type or paste the path instead.';

/**
 * "Browse…" next to a path field: the system file picker, or the folder
 * picker for folder fields. In a plain browser tab (which can't hand back
 * a real path) it shows disabled, with a tooltip saying why.
 */
export function PathBrowseButton({
  name,
  schema,
  kind,
  onPicked,
  compact = false,
}: {
  name: string;
  schema?: Record<string, any>;
  kind: PathFieldKind;
  onPicked: (path: string) => void;
  compact?: boolean;
}) {
  const label = kind === 'directory' ? 'Choose a folder' : 'Choose a file';
  const cls = `inline-flex items-center gap-1 flex-shrink-0 border border-gray-300 rounded-md font-medium text-gray-700 bg-white ${
    compact ? 'px-2 py-1 text-xs' : 'px-2.5 py-1.5 text-sm'
  }`;

  if (!isTauri) {
    return (
      <span title={BROWSER_ONLY_TIP} className="inline-flex flex-shrink-0">
        <button type="button" disabled aria-label={`${label} (desktop app only)`} className={`${cls} opacity-50 cursor-not-allowed`}>
          <FolderOpen className="w-3.5 h-3.5" />
          Browse…
        </button>
      </span>
    );
  }

  const handleClick = async () => {
    const picked =
      kind === 'directory'
        ? await pickDirectory(label)
        : await pickFile({ title: label, filters: fileFiltersFor(name, schema) });
    if (picked) onPicked(picked);
  };

  return (
    <button type="button" onClick={handleClick} title={label} aria-label={label} className={`${cls} hover:bg-gray-50`}>
      <FolderOpen className="w-3.5 h-3.5" />
      Browse…
    </button>
  );
}

/** A short note when a path field points at this computer rather than cloud storage. */
export function LocalFileNotice({ value, kind = 'file', compact = false }: { value: unknown; kind?: PathFieldKind; compact?: boolean }) {
  if (!isLocalPath(value)) return null;
  const text = kind === 'directory' ? LOCAL_FILE_NOTICE.replace('This file is', 'This folder is').replace('put the file', 'put the files') : LOCAL_FILE_NOTICE;
  return (
    <p
      data-testid="local-file-notice"
      className={`mt-1 flex items-start gap-1.5 text-gray-600 ${compact ? 'text-[11px]' : 'text-xs'} leading-snug`}
    >
      <Info className="w-3.5 h-3.5 mt-px flex-shrink-0 text-blue-500" />
      <span>{text}</span>
    </p>
  );
}

/**
 * Wraps a schema form's text input: when the field holds a file or folder
 * path, adds a Browse button beside it and the local-file note under it.
 * Any other field renders its input unchanged.
 */
export function PathFieldWrapper({
  name,
  schema,
  value,
  onPicked,
  compact = false,
  disabled = false,
  children,
}: {
  name: string;
  schema?: Record<string, any>;
  value: unknown;
  onPicked: (path: string) => void;
  compact?: boolean;
  /** Read-only field: keep the note, skip the button. */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const kind = pathFieldKind(name, schema);
  if (!kind) return <>{children}</>;
  return (
    <div>
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">{children}</div>
        {!disabled && <PathBrowseButton name={name} schema={schema} kind={kind} onPicked={onPicked} compact={compact} />}
      </div>
      <LocalFileNotice value={value} kind={kind} compact={compact} />
    </div>
  );
}
