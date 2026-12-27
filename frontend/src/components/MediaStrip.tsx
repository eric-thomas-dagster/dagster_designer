import { useState } from 'react';
import { API_BASE } from '@/services/api';
import type { MediaFile } from '@/lib/mediaFiles';

const AT_FIRST = 6;

/** The videos and recordings in a step's result, ready to play. `at` changes when the step has run again: the files keep their names. */
export function MediaStrip({ projectId, files, at, small }: { projectId: string; files: MediaFile[]; at?: string | number | null; small?: boolean }) {
  const [all, setAll] = useState(false);
  if (files.length === 0) return null;
  const src = (f: MediaFile) => `${API_BASE}/assets/${projectId}/local-file?path=${encodeURIComponent(f.path)}${at ? `&at=${encodeURIComponent(String(at))}` : ''}`;
  return (
    <ul aria-label="Files to play" className="mb-3 flex flex-wrap items-end gap-3">
      {(all ? files : files.slice(0, AT_FIRST)).map((f) => (
        <li key={f.path} className={f.kind === 'audio' ? 'w-64' : 'max-w-full'}>
          {f.kind === 'video'
            ? <video src={src(f)} controls preload="metadata" aria-label={f.name} className={`${small ? 'h-48' : 'h-80'} min-w-[8rem] max-w-full rounded-md bg-black`} />
            : <audio src={src(f)} controls preload="metadata" aria-label={f.name} className="w-full" />}
          <span className="mt-1 block max-w-[14rem] truncate text-xs text-gray-700" title={f.path}>{f.name}</span>
        </li>
      ))}
      {!all && files.length > AT_FIRST && <li><button type="button" onClick={() => setAll(true)} className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Show all {files.length}</button></li>}
    </ul>
  );
}
