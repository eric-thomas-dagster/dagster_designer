import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { installViaCli } from '@/lib/installViaCli';
import { alertProblem, buildAlert, mailServerFor, secretNameOf, type AlertAnswers, type AlertChannel } from '@/lib/localAlert';
import { restartForKeys } from '@/lib/restartForKeys';
import { validateProjectOrRollback } from '@/lib/validateProjectOrRollback';
import { envVarsApi, projectsApi } from '@/services/api';
import { KeyFromPlus } from './KeyFromPlus';
import { notify } from './Notifications';

const CHANNELS: { value: AlertChannel; label: string }[] = [
  { value: 'slack', label: 'Slack' }, { value: 'teams', label: 'Teams' }, { value: 'email', label: 'Email' },
];
const LINK_HELP: Record<'slack' | 'teams', string> = {
  slack: 'In Slack, add the “Incoming Webhooks” app to a channel and copy its link.',
  teams: 'In the Teams channel, open Workflows, choose “Post to a channel when a webhook request is received” and copy its link.',
};
const INPUT = 'mt-1 w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary';

/** Who to tell, and how, when a step (or one of the given checks) fails. Saves the link or password in the project's private .env, never in the step's file. */
export function LocalAlertForm({ taken, onDone, checks }: { taken: string[]; onDone: (added?: boolean) => void; checks?: string[] }) {
  const { currentProject, loadProject } = useProjectStore();
  const steps = (currentProject?.graph?.nodes ?? [])
    .filter((n: any) => (n.node_kind ?? n.data?.node_kind) === 'asset')
    .map((n: any) => String(n.data?.asset_key ?? n.id));
  const [a, setA] = useState<AlertAnswers>({
    steps: checks ? [] : steps, checks, channel: 'slack', webhook: '', to: '', from: '', server: '', password: '', alsoRecovery: false,
  });
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<AlertAnswers>) => setA((prev) => ({ ...prev, ...patch }));
  const problem = alertProblem(a);
  const plus = currentProject && <KeyFromPlus projectId={currentProject.id} names={[secretNameOf(a, taken)]} sayName onCopied={(saved) => set({ saved })} />;
  const copied = a.saved && (
    <span className="mt-1 block text-xs text-gray-600">Uses <span className="break-all font-mono">{a.saved}</span>, copied from Dagster+. <button type="button" onClick={() => set({ saved: undefined })} className="text-primary hover:underline">Paste one instead</button></span>
  );

  const save = async () => {
    if (!currentProject || problem || saving) return;
    const id = currentProject.id;
    setSaving(true);
    try {
      const { name, attributes, secrets } = buildAlert(a, taken);
      const before = (await envVarsApi.get(id)).variables;
      const others = before.filter((v) => !(v.key in secrets));
      await envVarsApi.update(id, [...others, ...Object.entries(secrets).map(([key, value]) => ({ key, value, is_sensitive: true }))]);
      const res = await installViaCli('failure_alert_sensor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: id, attributes, instance_name: name }),
      }, { componentName: 'Failure alert' });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) {
        await envVarsApi.update(id, before);
        throw new Error(typeof body.detail === 'string' ? body.detail : 'Install failed');
      }
      const result = await validateProjectOrRollback(id, async () => {
        await projectsApi.deleteComponentInstance(id, name);
        await envVarsApi.update(id, before);
      });
      await projectsApi.regenerateAssets(id, false);
      await loadProject(id);
      if (!result.ok) {
        notify.problem(`The alert would have broken the project, so it was undone:\n${result.error}`, { title: 'Alert not added' });
        return;
      }
      if (!(await restartForKeys(id))) {
        notify.warning('Alert added. It starts working the next time you open Dagster Designer (not now, because something is running).');
        onDone(true);
        return;
      }
      notify.success('Alert added. It sends a message within about a minute of a failure, while Dagster is running.');
      onDone(true);
    } catch (e) {
      notify.problem(e, { title: 'Couldn’t add the alert' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset disabled={saving} className="mt-3 space-y-4 rounded-md border border-gray-200 p-4 text-sm text-gray-900">
      {!checks && <div>
        <div className="font-medium">When one of these fails</div>
        {steps.length === 0 && <p className="mt-1 text-xs text-gray-600">Add a step first, then come back to be told about it.</p>}
        <div className="mt-1 max-h-40 space-y-1 overflow-y-auto">
          {steps.map((s) => (
            <label key={s} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={a.steps.includes(s)}
                onChange={(e) => set({ steps: e.target.checked ? [...a.steps, s] : a.steps.filter((x) => x !== s) })}
              />
              {s}
            </label>
          ))}
        </div>
      </div>}

      <div>
        <div className="font-medium">Tell me by</div>
        <div role="radiogroup" aria-label="Tell me by" className="mt-1 flex gap-4">
          {CHANNELS.map((c) => (
            <label key={c.value} className="flex items-center gap-1.5">
              <input type="radio" name="alert-channel" checked={a.channel === c.value} onChange={() => set({ channel: c.value, saved: undefined })} />
              {c.label}
            </label>
          ))}
        </div>
      </div>

      {a.channel === 'email' ? (
        <div className="grid grid-cols-2 gap-3">
          <label className="block">Send to<input className={INPUT} value={a.to} onChange={(e) => set({ to: e.target.value })} placeholder="you@company.com" /></label>
          <label className="block">Send from<input className={INPUT} value={a.from} onChange={(e) => set({ from: e.target.value })} placeholder="alerts@company.com" /></label>
          <label className="block">Mail server<input className={INPUT} value={a.server} onChange={(e) => set({ server: e.target.value })} placeholder={mailServerFor(a.from) || 'smtp.company.com'} /></label>
          {copied ? <div>Password{copied}</div> : (
            <div><label className="block">Password<input type="password" autoComplete="off" className={INPUT} value={a.password} onChange={(e) => set({ password: e.target.value })} /></label>{!a.password && plus}</div>
          )}
          <p className="col-span-2 text-xs text-gray-600">Gmail, Yahoo and iCloud need an “app password”, made in that account’s security settings.</p>
        </div>
      ) : copied ? <div>{a.channel === 'slack' ? 'Slack link' : 'Teams link'}{copied}</div> : (
        <div><label className="block">
          {a.channel === 'slack' ? 'Slack link' : 'Teams link'}
          <input type="password" autoComplete="off" className={INPUT} value={a.webhook} onChange={(e) => set({ webhook: e.target.value })} placeholder="https://…" />
          <span className="mt-1 block text-xs text-gray-600">{LINK_HELP[a.channel]}</span>
        </label>{!a.webhook && plus}</div>
      )}

      <label className="flex items-center gap-2">
        <input type="checkbox" checked={a.alsoRecovery} onChange={(e) => set({ alsoRecovery: e.target.checked })} />
        Also tell me when it works again
      </label>

      <div className="flex items-center gap-3">
        <button
          onClick={save}
          disabled={!!problem || saving}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60"
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {saving ? 'Adding the alert…' : 'Add alert'}
        </button>
        <button onClick={() => onDone()} className="text-xs text-gray-600 hover:text-gray-900">Cancel</button>
        {problem && (checks || steps.length > 0) && <span className="text-xs text-gray-500">{problem}</span>}
      </div>
      <p className="text-xs text-gray-500">Links and passwords are kept in this project’s private .env file on this computer.</p>
    </fieldset>
  );
}
