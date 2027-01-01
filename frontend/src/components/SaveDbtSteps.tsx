import { Database, GitPullRequest } from 'lucide-react';
import type { DbtSteps } from '@/services/api';

export type SaveWhere = 'dbt' | 'step';

/** Under the steps of something that dbt makes: keep them as a dbt model, or as a step outside dbt. */
export function SaveWhereChoice({ home, value, onChange }: { home: DbtSteps; value: SaveWhere; onChange: (v: SaveWhere) => void }) {
  const each = [
    { v: 'dbt', label: 'A dbt model', about: `In ${home.dbt_project}, next to your other models` },
    { v: 'step', label: 'A step of its own', about: 'On the map, outside dbt' },
  ] as const;
  return (
    <div role="radiogroup" aria-label="Save as" className="space-y-1.5">
      {each.map(({ v, label, about }) => (
        <label key={v} className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 ${value === v ? 'border-green-600 bg-green-50' : 'border-gray-200 hover:bg-gray-50'}`}>
          <input type="radio" name="save-where" className="mt-0.5" checked={value === v} onChange={() => onChange(v)} />
          <span><span className="block text-sm text-gray-900">{label}</span><span className="block text-xs text-gray-500">{about}</span></span>
        </label>
      ))}
    </div>
  );
}

/** What saving as a dbt model does, and how a new one is built. */
export function DbtSaveOptions({ home, builtAs, onBuiltAs }: { home: DbtSteps; builtAs: 'view' | 'table'; onBuiltAs: (v: 'view' | 'table') => void }) {
  return (
    <>
      {!home.model && (
        <label className="block text-xs text-gray-600">
          Built as
          <select value={builtAs} onChange={(e) => onBuiltAs(e.target.value as 'view' | 'table')} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900">
            <option value="view">A view: always up to date</option>
            <option value="table">A table: quicker to read, as new as its last run</option>
          </select>
        </label>
      )}
      <p className="flex items-start gap-1.5 text-xs text-gray-500">
        {home.sent_to ? <GitPullRequest className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" /> : <Database className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />}
        {home.sent_to
          ? <span>This dbt project lives in {home.sent_to}. Saving opens a pull request there. The {home.model ? 'change' : 'model'} shows up here once it is merged and you get the latest version.</span>
          : <span>Your steps are written as plain dbt SQL. You can open them here again.</span>}
      </p>
    </>
  );
}
