// One look for what a project sends and shows: its colors worked out the way the library does, and slides described as shapes and words.
import { pickable } from './emailPreview';

export interface BrandSettings {
  company_name?: string; accent_color?: string; chart_colors?: string[]; logo_path?: string; logo_url?: string; font_family?: string; font_files?: string[]; footer?: string;
  pptx_template_path?: string; docx_template_path?: string; letterhead_path?: string;
  pptx_templates?: Record<string, string>; docx_templates?: Record<string, string>; xlsx_templates?: Record<string, string>; pictures?: Record<string, string>;
  letterhead_top?: number; letterhead_bottom?: number;
}
export interface Brand { step: string; key: string; settings: BrandSettings; files: string[]; fonts?: Record<string, string>; source: { url?: string | null; branch?: string | null; folder?: string | null; /** Its name among the brandings kept on this computer. */ saved?: string | null } | null; /** The kept one that is just like this. */ kept_as?: string | null }
export interface BrandStep { step: string; name: string; kind: string; branding: string | null; own: string[] }
export interface SavedBranding { name: string; company_name: string; accent_color: string }
export interface BrandingState { brandings: Brand[]; steps: BrandStep[]; ready: boolean; needs: string; saved?: SavedBranding[] }
export interface FoundFiles { look: string; items: { n: number; name: string; label: string; kind: BrandFileKind }[]; skipped: { name: string; url: string; why: string }[]; more: boolean; signed_in: boolean }
export type BrandFileKind = 'logo' | 'picture' | 'powerpoint' | 'word' | 'excel' | 'letterhead' | 'font';

export interface DeckItem {
  kind: 'box' | 'circle' | 'text' | 'chart' | 'table' | 'logo' | 'picture'; x: number; y: number; w: number; h: number;
  color?: string; see?: number; round?: boolean; text?: string; size?: number; bold?: boolean; heading?: boolean; align?: 'left' | 'center' | 'right'; middle?: boolean; example?: string;
  type?: 'bars' | 'ranking' | 'line' | 'ring'; name?: string;
}
export interface Deck { name: string; slides: { name: string; about: string; background: string; items: DeckItem[] }[] }

export const MAIN = '#4136d1';
/** Goes with any main color until more are chosen. The backend writes the same ones into the file. */
const SPARE = ['#f2a600', '#00a38d', '#e4572e'];

/** `share` of color a over color b. */
export function mix(a: string, b: string, share: number): string {
  const part = (c: string, i: number) => parseInt(c.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(part(a, i) * share + part(b, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}
const light = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
export const contrast = (a: string, b: string) => { const [low, high] = [light(a), light(b)].sort((x, y) => x - y); return (high + 0.05) / (low + 0.05); };
export const wordsOn = (fill: string) => (contrast('#ffffff', fill) >= 3 ? '#ffffff' : '#0b0b0b');

export interface Look { main: string; dark: string; light: string; white: string; black: string; gray: string; second: string; third: string; fourth: string; font: string }

export function lookOf(s: BrandSettings): Look {
  const chosen = (s.chart_colors ?? []).filter((c) => /^#[0-9a-f]{6}$/i.test(c));
  const main = pickable(s.accent_color, MAIN);
  let dark = mix(main, '#14121f', 0.3);
  while (contrast(dark, '#ffffff') < 9) dark = mix(dark, '#000000', 0.85);
  const [, second, third, fourth] = [...(chosen.length ? chosen : [main]), ...SPARE.filter((c) => !chosen.includes(c))];
  return { main, dark, light: mix(main, '#ffffff', 0.08), white: '#ffffff', black: '#0b0b0b', gray: '#6b6b73', second, third, fourth, font: s.font_family || 'Helvetica, Arial, sans-serif' };
}

export const colorIn = (look: Look, color: string | undefined) => (color && color in look ? look[color as keyof Look] : color || look.black);

/** What a slide's words could say: the example, or the names of what goes in. */
export const shownText = (i: DeckItem) => i.example || (i.text ?? '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, n: string) => n.charAt(0).toUpperCase() + n.slice(1));

export const fileName = (path?: string) => (path ?? '').split('/').pop() ?? '';
/** What is set, without what is empty, so that an emptied field is taken out of the file. */
export function withoutEmpty(s: BrandSettings): BrandSettings {
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== '' && v != null && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Object.keys(v).length)).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
}

export interface TemplateFile { file: string; label: string; kind: BrandFileKind; standard: boolean }
export function templatesOf(s: BrandSettings): TemplateFile[] {
  const one = (path: string | undefined, kind: BrandFileKind, label: string): TemplateFile[] => (path ? [{ file: fileName(path), label, kind, standard: true }] : []);
  const more = (named: Record<string, string> | undefined, kind: BrandFileKind) => Object.entries(named ?? {}).map(([label, path]) => ({ file: fileName(path), label, kind, standard: false }));
  return [
    ...one(s.pptx_template_path, 'powerpoint', 'PowerPoint'), ...more(s.pptx_templates, 'powerpoint'), ...one(s.docx_template_path, 'word', 'Word'), ...more(s.docx_templates, 'word'),
    ...more(s.xlsx_templates, 'excel'), ...one(s.letterhead_path, 'letterhead', 'Letterhead for PDFs'),
  ];
}
export const ACCEPTS: Record<BrandFileKind, string> = { logo: '.png,.jpg,.jpeg', picture: '.png,.jpg,.jpeg', powerpoint: '.pptx,.potx', word: '.docx,.dotx', excel: '.xlsx,.xltx', letterhead: '.pdf,.png,.jpg,.jpeg', font: '.ttf' };
/** What a dropped template is, by its name. */
export function kindOf(name: string): BrandFileKind | null {
  const end = `.${name.split('.').pop()?.toLowerCase()}`;
  return (['powerpoint', 'word', 'excel', 'letterhead'] as const).find((k) => ACCEPTS[k].split(',').includes(end)) ?? null;
}

/** What a font needs to show up right. Office files only name theirs; what the project draws itself can take it from a file. */
export function fontNote(family: string | undefined, fonts: Record<string, string> = {}): string {
  const name = (family ?? '').split(',')[0].trim();
  if (!name) return 'Add the .ttf file to use a font of your own. Google Fonts has many free ones.';
  if (Object.values(fonts).includes(name)) return `Charts and PDFs carry ${name} with them. PowerPoint and Word show it on computers that have it.`;
  return 'Shows on computers that have this font. Add its .ttf file so charts and PDFs always do.';
}
