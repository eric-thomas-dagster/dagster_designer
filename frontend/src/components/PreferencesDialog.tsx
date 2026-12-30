import { useEffect, useState } from 'react';
import { X, SlidersHorizontal } from 'lucide-react';
import { useGroupByCodeLocation } from '@/hooks/useGroupByCodeLocation';
import { GroupByLocationToggle } from './GroupByLocationToggle';
import { useThemePref } from '@/hooks/useThemePref';
import type { ThemePref } from '@/lib/theme';
import { useDesktopAlerts } from '@/hooks/useDesktopAlerts';
import { useRunNotificationsPref } from '@/hooks/useRunNotificationsPref';
import type { RunNotifications } from '@/lib/runNotificationsPref';
import { useBackgroundModePref } from '@/hooks/useBackgroundMode';
import { isTauri } from '@/services/tauri';
import { useSimpleMode } from '@/hooks/useSimpleMode';
import { IS_MAC } from '@/lib/platform';
import { useEscape } from '@/hooks/useEscape';

// Same lightweight module-level pub-sub as SettingsDialog.tsx, kept as a
// separate dialog on purpose: Settings holds credentials/config you set
// once and rarely touch again (API keys, projects folder, GitHub) --
// Preferences holds "how do I want this to look/behave" choices you might
// flip often, so they don't belong mixed into the same screen.
type Listener = (open: boolean) => void;
let isOpen = false;
let listeners: Listener[] = [];

function emit() {
  listeners.forEach((l) => l(isOpen));
}

export function openPreferences() {
  isOpen = true;
  emit();
}

function closePreferencesInternal() {
  isOpen = false;
  emit();
}

/** Renders the Preferences modal. Mount once near the app root. */
export function PreferencesHost() {
  const [open, setOpen] = useState(isOpen);
  useEffect(() => {
    listeners.push(setOpen);
    return () => { listeners = listeners.filter((l) => l !== setOpen); };
  }, []);

  if (!open) return null;
  return <PreferencesDialog onClose={closePreferencesInternal} />;
}

function PreferencesDialog({ onClose }: { onClose: () => void }) {
  useEscape(onClose);
  const [groupByLocationPref, setGroupByLocationPref] = useGroupByCodeLocation();
  const [themePref, setThemePref] = useThemePref();
  const [runNotifications, setRunNotifications] = useRunNotificationsPref();
  const { permission, ask } = useDesktopAlerts();
  const [keepInTray, setKeepInTray] = useBackgroundModePref();
  const { simple, showAdvanced, setSimpleMode, setShowAdvanced } = useSimpleMode();

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-6">
        <div className="flex items-center justify-between mb-1">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-5 h-5 text-primary" />
            <h2 className="text-lg font-semibold">Preferences</h2>
          </div>
          <button onClick={onClose} aria-label="Close">
            <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
          </button>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Saved on this computer and applied everywhere in the app. For API keys, the projects
          folder, and GitHub, see Settings instead.
        </p>

        <div className="space-y-3">
          <div className="py-2 border-t border-gray-100 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm text-gray-900">Simple mode</div>
                <div className="text-xs text-gray-500 mt-0.5">
                  Plain words (Run, not Materialize; Table or file, not Asset) and a shorter sidebar, with the developer
                  tabs tucked away. Your project doesn't change.
                </div>
              </div>
              <label className="inline-flex items-center flex-shrink-0">
                <input type="checkbox" checked={simple} onChange={(e) => setSimpleMode(e.target.checked)} className="w-3.5 h-3.5" />
              </label>
            </div>
            {simple && (
              <div className="flex items-center justify-between gap-3 pl-3 border-l-2 border-gray-100">
                <div className="min-w-0">
                  <div className="text-sm text-gray-900">Show advanced features</div>
                  <div className="text-xs text-gray-500 mt-0.5">Adds the Code, Resources and dbt tabs and the Dagster+ deployment controls.</div>
                </div>
                <label className="inline-flex items-center flex-shrink-0">
                  <input type="checkbox" checked={showAdvanced} onChange={(e) => setShowAdvanced(e.target.checked)} className="w-3.5 h-3.5" />
                </label>
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 py-2 border-t border-gray-100">
            <div className="min-w-0">
              <div className="text-sm text-gray-900">Appearance</div>
              <div className="text-xs text-gray-500 mt-0.5">
                Auto follows your computer's light/dark setting and stays live if you change it.
              </div>
            </div>
            <div className="inline-flex rounded border border-gray-200 overflow-hidden flex-shrink-0">
              {(['light', 'dark', 'auto'] as ThemePref[]).map((v) => (
                <button
                  key={v}
                  onClick={() => setThemePref(v)}
                  className={`px-2.5 py-1 text-xs font-medium capitalize ${
                    themePref === v ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  {v}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 py-2 border-t border-gray-100">
            <div className="min-w-0">
              <div className="text-sm text-gray-900">Group by code location</div>
              <div className="text-xs text-gray-500 mt-0.5">
                On Catalog, Automation, Insights, Monitors, Ingestions, and Resources: break
                unfiltered lists into one section per code location when a project has more
                than one.
              </div>
            </div>
            <GroupByLocationToggle value={groupByLocationPref} onChange={setGroupByLocationPref} showLabel={false} />
          </div>
          <div className="flex items-center justify-between gap-3 py-2 border-t border-gray-100">
            <div className="min-w-0">
              <div className="text-sm text-gray-900">Desktop alerts</div>
              <div className="text-xs text-gray-500 mt-0.5">
                When a run finishes, or a check doesn't pass. Messages inside the app always show either way.
                {permission === 'denied' && ' Your browser is blocking these: allow notifications for this page in its site settings.'}
              </div>
            </div>
            <select
              value={runNotifications}
              onChange={(e) => { setRunNotifications(e.target.value as RunNotifications); if (e.target.value !== 'off') void ask(); }}
              aria-label="Desktop alerts"
              className="flex-shrink-0 rounded border border-gray-300 bg-white px-2 py-1 text-xs"
            >
              <option value="all">Every run</option>
              <option value="failures">When something fails</option>
              <option value="off">Never</option>
            </select>
          </div>
          {isTauri && (
            <div className="flex items-start justify-between gap-4 mt-4">
              <div>
                <div className="text-sm font-medium text-gray-900">{IS_MAC ? 'Keep running in the menu bar' : 'Keep running in the tray'}</div>
                <div className="text-xs text-gray-500 mt-0.5">
                  Closing the window keeps Dagster Designer running in the {IS_MAC ? 'menu bar' : 'system tray'} so it can notify you about Dagster+
                  runs. On by default when you have a Dagster+ project. Open-source projects only run while the window is open.
                </div>
              </div>
              <label className="inline-flex items-center flex-shrink-0">
                <input type="checkbox" checked={keepInTray} onChange={(e) => setKeepInTray(e.target.checked)} className="w-3.5 h-3.5" />
              </label>
            </div>
          )}
        </div>

        <div className="flex justify-end mt-6">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-accent"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
