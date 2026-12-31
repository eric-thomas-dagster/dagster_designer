import type { BatchInstallItem } from './installViaCli';

/** What a color picker can show for a color typed by hand. It only knows #rrggbb. */
export function pickable(color: unknown, otherwise = '#4136d1'): string {
  const c = String(color ?? '').trim();
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(c)) return `#${[...c.slice(1)].map((d) => d + d).join('')}`.toLowerCase();
  return otherwise;
}

/** Settings that hold a color, and not the name of a column with one. */
export const isColor = (setting: string | undefined) => /(^|_)(accent|theme|background)_colou?r$/.test(setting ?? '');

/** The settings of the designed email a template sends, or null when it sends none. */
export function emailOf(steps: BatchInstallItem[]): Record<string, any> | null {
  const mail = steps.find((s) => s.component_id === 'smtp_send_asset')?.attributes;
  return mail && (mail.text_format === 'markdown' || mail.html_template || mail.html_template_url) ? mail : null;
}

/** Links in a preview do nothing: following one inside it would replace the email. */
export const withoutLinks = (html: string) => {
  const quiet = '<base target="_blank">';
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => h + quiet) : quiet + html;
};

const KEY = 'designer:test-email-to';
export const lastTestAddress = () => { try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; } };
export const keepTestAddress = (to: string) => { try { localStorage.setItem(KEY, to); } catch { /* private window */ } };
