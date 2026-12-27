import { useState } from 'react';
import { BellRing, Mail } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { useDesktopAlerts } from '@/hooks/useDesktopAlerts';
import { useRunNotificationsPref } from '@/hooks/useRunNotificationsPref';
import type { RunNotifications } from '@/lib/runNotificationsPref';
import { describeAlert } from '@/lib/localAlert';
import { projectsApi } from '@/services/api';
import { isTauri, sendNativeNotification } from '@/services/tauri';
import { confirmDialog, notify } from './Notifications';
import { LocalAlertForm } from './LocalAlertForm';

const CHOICES: { value: RunNotifications; label: string; help: string }[] = [
  { value: 'failures', label: 'When something fails', help: 'A run fails, or a check doesn’t pass.' },
  { value: 'all', label: 'Every time a run finishes', help: 'Whether it worked, failed or was canceled.' },
  { value: 'off', label: 'Never', help: 'You still see messages inside the app.' },
];

/** Alerts that work for a project on this computer: a desktop notification, and Slack, Teams or email messages. */
export function LocalAlerts() {
  const { currentProject, loadProject } = useProjectStore();
  const [pref, setPref] = useRunNotificationsPref();
  const { permission, ask } = useDesktopAlerts();
  const [adding, setAdding] = useState(false);

  const test = async () => {
    if (await sendNativeNotification('Dagster Designer', 'This is what an alert looks like.')) {
      notify.success(`Test alert sent. If nothing popped up, check your computer’s notification settings for ${isTauri ? 'Dagster Designer' : 'your browser'}.`);
    } else {
      notify.warning('This computer doesn’t let Dagster Designer show alerts. You can allow it in its notification settings.');
    }
  };

  const alerts = (currentProject?.components ?? []).filter((c) => c.component_type.endsWith('FailureAlertSensorComponent'));
  const remove = async (id: string, what: string) => {
    if (!currentProject || !(await confirmDialog(`“${what}” will stop.`, { title: 'Remove this alert?', destructive: true }))) return;
    try {
      await projectsApi.deleteComponentInstance(currentProject.id, id);
      await loadProject(currentProject.id);
    } catch (e) {
      notify.problem(e, { title: 'Couldn’t remove the alert' });
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <section className="rounded-lg border border-gray-200 bg-white p-5">
        <div className="flex items-start gap-3">
          <BellRing className="mt-0.5 h-5 w-5 flex-shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-gray-900">Tell me on this computer</h3>
            <p className="mt-0.5 text-xs text-gray-600">
              {isTauri
                ? 'A desktop notification, while Dagster Designer is open or in the tray.'
                : 'A desktop notification, while Dagster Designer is open in a browser tab.'}
            </p>
            {permission === 'default' && (
              <button onClick={ask} className="mt-3 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent">
                Turn on
              </button>
            )}
            {(permission === 'denied' || permission === 'unsupported') && (
              <p className="mt-3 text-xs text-gray-700">
                {permission === 'denied'
                  ? 'Your browser is blocking these. Allow notifications for this page in its site settings, then reload.'
                  : 'This browser can’t show them. You’ll still see messages inside this page.'}
              </p>
            )}
            {permission === 'granted' && (
              <>
                <div role="radiogroup" aria-label="When to notify me" className="mt-3 space-y-2">
                  {CHOICES.map((c) => (
                    <label key={c.value} className="flex cursor-pointer items-start gap-2 text-sm text-gray-900">
                      <input type="radio" name="run-notifications" checked={pref === c.value} onChange={() => setPref(c.value)} className="mt-1" />
                      <span>{c.label}<span className="block text-xs text-gray-500">{c.help}</span></span>
                    </label>
                  ))}
                </div>
                <button onClick={test} className="mt-3 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                  Send a test
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-gray-200 bg-white p-5">
        <div className="flex items-start gap-3">
          <Mail className="mt-0.5 h-5 w-5 flex-shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-gray-900">Send a Slack, Teams or email message</h3>
            <p className="mt-0.5 text-xs text-gray-600">When a step fails. Messages go out while this project’s Dagster is running.</p>
            {alerts.length > 0 && (
              <ul className="mt-3 divide-y divide-gray-100 rounded-md border border-gray-200">
                {alerts.map((c) => {
                  const what = describeAlert(c.attributes);
                  return (
                    <li key={c.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm text-gray-900">
                      {what}
                      <button onClick={() => remove(c.id, what)} aria-label={`Remove: ${what}`} className="text-xs text-gray-500 hover:text-red-600">Remove</button>
                    </li>
                  );
                })}
              </ul>
            )}
            {adding ? (
              <LocalAlertForm taken={alerts.map((c) => String(c.attributes?.sensor_name ?? c.id))} onDone={() => setAdding(false)} />
            ) : (
              <button
                onClick={() => setAdding(true)}
                className="mt-3 inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent"
              >
                {alerts.length ? 'Add another' : 'Set up a message'}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
