// One look for what a project sends and shows: its colors worked out the way the library does, and slides described as shapes and words.
import { pickable } from './emailPreview';

export interface BrandSettings {
  company_name?: string; accent_color?: string; chart_colors?: string[]; logo_path?: string; logo_url?: string; font_family?: string; font_files?: string[]; footer?: string;
  pptx_template_path?: string; docx_template_path?: string; letterhead_path?: string;
  pptx_templates?: Record<string, string>; docx_templates?: Record<string, string>; xlsx_templates?: Record<string, string>; pictures?: Record<string, string>;
  letterhead_top?: number; letterhead_bottom?: number;
  /** Where the newest version of a file is, by its path. */ file_links?: Record<string, string>;
}
export interface Brand { step: string; key: string; settings: BrandSettings; files: string[]; fonts?: Record<string, string>; source: { url?: string | null; branch?: string | null; folder?: string | null; /** Its name among the brandings kept on this computer. */ saved?: string | null } | null; /** Dagster takes what is newest in the repository by itself. */ follows?: boolean; /** What is saved here goes to the repository by itself. */ sends?: boolean; /** Changes whenever the settings or a file do. */ mark?: string | null; /** The kept one that is just like this. */ kept_as?: string | null }
export interface BrandStep { step: string; name: string; kind: string; branding: string | null; own: string[] }
export interface SavedBranding { name: string; company_name: string; accent_color: string }
export interface BrandingState { brandings: Brand[]; steps: BrandStep[]; ready: boolean; needs: string; saved?: SavedBranding[] }
export interface FoundFiles { look: string; items: { n: number; name: string; label: string; kind: BrandFileKind; /** Only opens with the Google sign-in. */ private?: boolean }[]; skipped: { name: string; url: string; why: string }[]; more: boolean; signed_in: boolean }
export type BrandFileKind = 'logo' | 'picture' | 'powerpoint' | 'word' | 'excel' | 'letterhead' | 'font';

export interface DeckItem {
  kind: 'box' | 'circle' | 'text' | 'chart' | 'table' | 'logo' | 'picture'; x: number; y: number; w: number; h: number;
  color?: string; see?: number; round?: boolean; text?: string; size?: number; bold?: boolean; heading?: boolean; align?: 'left' | 'center' | 'right'; middle?: boolean; example?: string;
  type?: 'bars' | 'ranking' | 'line' | 'ring'; name?: string;
}
export interface Deck { name: string; slides: { name: string; about: string; background: string; items: DeckItem[] }[] }

export const MAIN = '#4136d1';
/** A half goes to the even number, as in Python, so the colors are exactly the library's. */
const round = (v: number) => { const r = Math.round(v); return r - v === 0.5 && r % 2 ? r - 1 : r; };
/** `share` of color a over color b. */
export function mix(a: string, b: string, share: number): string {
  const part = (c: string, i: number) => parseInt(c.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => round(part(a, i) * share + part(b, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}
const linear = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
const light = (c: string) => linear(c).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
export const contrast = (a: string, b: string) => { const [low, high] = [light(a), light(b)].sort((x, y) => x - y); return (high + 0.05) / (low + 0.05); };
export const wordsOn = (fill: string) => (contrast('#ffffff', fill) >= 3 ? '#ffffff' : '#0b0b0b');

/** How red-blind and green-blind readers see a color (Machado et al. 2009). */
const COLOR_BLIND = [
  [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
];
const times = (rows: number[][], c: number[]) => rows.map((r) => r.reduce((sum, w, i) => sum + w * c[i], 0));
/** How different two colors look (OKLab), for the reader who sees the least difference. */
function apart(a: string, b: string): number {
  const lab = (c: number[]) => times([[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.0782717662, -0.808675766]],
    times([[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]], c.map((v) => Math.max(0, v))).map((v) => v ** (1 / 3)));
  const gap = (x: number[], y: number[]) => { const q = lab(y); return 100 * Math.hypot(...lab(x).map((v, i) => v - q[i])); };
  const la = linear(a), lb = linear(b);
  return Math.min((gap(la, lb) * 8) / 15, ...COLOR_BLIND.map((m) => gap(times(m, la), times(m, lb))));
}
function hslOf(c: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255), high = Math.max(r, g, b), low = Math.min(r, g, b), d = high - low, l = (high + low) / 2;
  if (!d) return [0, 0, l];
  return [(((high === r ? (g - b) / d : high === g ? 2 + (b - r) / d : 4 + (r - g) / d) / 6) % 1 + 1) % 1, d / (l <= 0.5 ? high + low : 2 - high - low), l];
}
function fromHsl(h: number, s: number, l: number): string {
  const part = (n: number) => { const k = (n + h * 12) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return `#${[0, 8, 4].map((n) => round(part(n) * 255).toString(16).padStart(2, '0')).join('')}`;
}
/** The colors a chart takes, in order, the way the library works them out (`_brand_palette`): the chosen ones, then lighter and darker ones of those. With only a main color, calm companions are made from it. */
export function chartPalette(main: string, chosen: string[] = [], count = 8): string[] {
  const palette = chosen.length ? chosen.map((c) => c.toLowerCase()) : [main];
  const [h, full] = hslOf(palette[0]), s = Math.min(Math.max(full * 0.8, 0.25), 0.5), own = [...palette];
  const companions = [180, 40, -40, 140, -140, 90, -90, 0].flatMap((turn) => [0.36, 0.66, 0.5].map((l) => fromHsl((((h + turn / 360) % 1) + 1) % 1, s, l)));
  const tones = own.length > 1 ? ([['#ffffff', 0.55], ['#000000', 0.6], ['#ffffff', 0.3]] as const).flatMap(([to, share]) => own.map((c) => mix(c, to, share))) : [];
  for (const [candidates, steps] of [[tones, [8, 6]], [companions, [9, 8, 7, 6, 5, 4, 0]]] as const) {
    while (palette.length < count) {
      let found: string | undefined;
      for (const need of steps) if ((found = candidates.find((c) => !palette.includes(c) && palette.every((p) => apart(c, p) >= need)))) break;
      if (!found) break;
      palette.push(found);
    }
  }
  return palette;
}

export interface Look { main: string; dark: string; light: string; white: string; black: string; gray: string; second: string; third: string; fourth: string; /** The color next to the main one in the artwork. */ glow: string; font: string; headings: string }

export function lookOf(s: BrandSettings): Look {
  const chosen = (s.chart_colors ?? []).filter((c) => /^#[0-9a-f]{6}$/i.test(c));
  const main = pickable(s.accent_color, MAIN);
  let dark = mix(main, '#14121f', 0.3);
  while (contrast(dark, '#ffffff') < 9) dark = mix(dark, '#000000', 0.85);
  const [second, third, fourth] = chartPalette(main, chosen).filter((c) => c !== main);
  let glow = chosen.length > 1 ? second : mix(main, '#ffffff', 0.55);
  while (contrast(glow, dark) < 4) glow = mix(glow, '#ffffff', 0.85);
  const font = s.font_family || 'Helvetica, Arial, sans-serif';
  return { main, dark, light: mix(main, '#ffffff', 0.08), white: '#ffffff', black: '#0b0b0b', gray: '#6b6b73', second, third, fourth, glow, font, headings: s.font_family || 'Georgia, serif' };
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
