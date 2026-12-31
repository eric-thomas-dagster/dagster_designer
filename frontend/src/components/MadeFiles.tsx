import { useState } from 'react';
import { Download } from 'lucide-react';
import type { TryFile } from '@/services/api';

/** The charts and files an agent made. `at`: where one can be had. */
export function MadeFiles({ files, at }: { files: TryFile[]; at: (file: TryFile) => string }) {
  return <ul aria-label="Files it made" className="space-y-2">{files.map((f) => <li key={f.id}><Made file={f} at={at(f)} /></li>)}</ul>;
}

/** A chart is shown; anything else is there to save. They aren't kept as long as what was said. */
function Made({ file, at }: { file: TryFile; at: string }) {
  const [gone, setGone] = useState(false);
  if (gone) return <p className="text-xs text-gray-500">{file.name} isn’t kept any more. Ask for it again.</p>;
  if (file.type.startsWith('image/')) return <a href={at} target="_blank" rel="noreferrer" title="Open it larger"><img src={at} alt={file.name} onError={() => setGone(true)} className="max-h-80 rounded-md border border-gray-200 bg-white" /></a>;
  return <a href={at} download={file.name} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50"><Download className="h-3.5 w-3.5" /> {file.name}</a>;
}
