import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { TableNotes } from '@/services/api';
import { ConnectionField } from './ConnectionField';
import { LookupPicker } from './LookupPicker';

export interface Keep { where: 'project' | 'github'; connection: string; repo: string; folder: string }
export const GITHUB = ['GithubResource'];
export const isRepo = (repo: string) => /^[\w.-]+\/[\w.-]+$/.test(repo);
const LABEL = 'block text-xs font-medium text-gray-700';

/** Where what agents should know is kept: with the project, or in a repository a team looks after. */
export function NotesPlaceFields({ projectId, value, onChange, notes, looking, error, onRetry }: {
  projectId: string; value: Keep; onChange: (patch: Partial<Keep>) => void; notes?: TableNotes; looking: boolean; error: string | null; onRetry: () => void;
}) {
  // Most keep it with the project, so it only starts open where that isn't so.
  const [open] = useState(value.where === 'github');
  return (
    <details open={open} className="mt-5 border-t border-gray-200 pt-3">
      <summary className="cursor-pointer select-none text-gray-700 hover:text-gray-900">More options <span className="text-xs text-gray-500">What they know is kept in {value.where === 'project' ? 'this project' : value.repo || 'GitHub'}</span></summary>
    <fieldset className="mt-3">
      <legend className="float-left mb-1 w-full font-medium">Where should what they know be kept?</legend>
      <div className="clear-both space-y-1.5">
        <label className="flex items-start gap-2"><input type="radio" name="notes-place" className="mt-1" checked={value.where === 'project'} onChange={() => onChange({ where: 'project' })} />
          <span>In this project</span></label>
        <label className="flex items-start gap-2"><input type="radio" name="notes-place" className="mt-1" checked={value.where === 'github'} onChange={() => onChange({ where: 'github' })} />
          <span>In a GitHub repository <span className="block text-xs text-gray-500">Your team can review changes there, and other projects can use it too.</span></span></label>
      </div>
      {value.where === 'github' && (
        <div className="ml-6 mt-3 space-y-2.5">
          <div><span className={LABEL}>GitHub connection</span><div className="mt-1"><ConnectionField value={value.connection} wanted={GITHUB} onChange={(connection) => onChange({ connection })} /></div></div>
          {value.connection && (
            <>
              <div><span className={LABEL}>Repository</span>
                <LookupPicker projectId={projectId} lookup={{ what: 'github_repositories', noun: 'repository', connection: value.connection, keep: 'name', many: false }} label="Repository" placeholder="owner/name"
                  value={value.repo ? [value.repo] : []} read={(t) => [t.trim().replace(/^https:\/\/github\.com\//, '').replace(/(\.git)?\/?$/, '')]} onChange={([repo = '']) => onChange({ repo })} />
              </div>
              <Folder key={value.folder} value={value.folder} onChange={(folder) => onChange({ folder })} />
            </>
          )}
          {value.repo && !isRepo(value.repo) && <p className="text-xs text-amber-700">Write the repository as owner/name.</p>}
          {looking && <p role="status" className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading what is there…</p>}
          {error && <p role="alert" className="break-words text-xs text-red-700">{error} <button type="button" onClick={onRetry} className="text-primary underline">Try again</button></p>}
          {notes && !looking && !error && (
            <p className="text-xs text-gray-600">{notes.tables.length + notes.metrics.length
              ? `It describes ${notes.tables.length} ${notes.tables.length === 1 ? 'table' : 'tables'} and ${notes.metrics.length} key ${notes.metrics.length === 1 ? 'number' : 'numbers'} already. An agent may read every table in this folder.`
              : 'Nothing is there yet. What you fill in next is saved there.'}</p>
          )}
          {notes?.problems.map((p) => <p key={p} className="break-words text-xs text-amber-700">{p}</p>)}
        </div>
      )}
    </fieldset>
    </details>
  );
}

/** Read once it is left, not at every letter. */
function Folder({ value, onChange }: { value: string; onChange: (folder: string) => void }) {
  return (
    <label className={LABEL}>Folder
      <input defaultValue={value} onBlur={(e) => { const f = e.target.value.trim(); if (f !== value) onChange(f); }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        placeholder="The whole repository" className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500" />
    </label>
  );
}
