import { describe, expect, it } from 'vitest';
import { contrast, fontNote, kindOf, lookOf, shownText, templatesOf, withoutEmpty } from './branding';
import { pickConnectionTypes } from './connectionTypes';
import { FILES, toolSettings } from './agentLookups';

describe('branding', () => {
  it('works out a whole look from one color, readable for a light one too', () => {
    for (const c of ['#b4532a', '#ffe14d', '#000000', undefined]) {
      const look = lookOf({ accent_color: c });
      expect(contrast(look.dark, '#ffffff')).toBeGreaterThanOrEqual(9);
      expect(new Set([look.main, look.second, look.third, look.fourth]).size).toBe(4);
    }
    expect(lookOf({ accent_color: '#111111', chart_colors: ['#111111', '#222222', '#333333', '#444444'] }).fourth).toBe('#444444');
  });
  it('leaves out what is empty, so an emptied field goes from the file', () => {
    expect(withoutEmpty({ company_name: ' Acme ', footer: '', chart_colors: [], pictures: {}, letterhead_top: 0 })).toEqual({ company_name: 'Acme', letterhead_top: 0 });
  });
  it('lists the templates and knows a file by its name', () => {
    expect(templatesOf({ pptx_template_path: 'branding/a.pptx', pptx_templates: { Sales: 'branding/b.pptx' }, letterhead_path: 'branding/l.pdf' }).map((t) => [t.label, t.file, t.standard]))
      .toEqual([['PowerPoint', 'a.pptx', true], ['Sales', 'b.pptx', false], ['Letterhead for PDFs', 'l.pdf', true]]);
    expect([kindOf('Deck.POTX'), kindOf('x.docx'), kindOf('x.pdf'), kindOf('x.txt')]).toEqual(['powerpoint', 'word', 'letterhead', null]);
  });
  it('shows an example, or the names of what goes in', () => {
    expect(shownText({ kind: 'text', x: 0, y: 0, w: 1, h: 1, text: '{{title}}' })).toBe('Title');
    expect(shownText({ kind: 'text', x: 0, y: 0, w: 1, h: 1, text: '{{title}}', example: 'Hello' })).toBe('Hello');
  });
  it('is not among the accounts to connect, and the files agents make use it', () => {
    expect(pickConnectionTypes([{ id: 'branding_resource', name: 'Branding' }, { id: 'slack_resource', name: 'Slack' }], 'brand')).toEqual([]);
    const brand = { id: 'b', component_type: 'dagster_community_components.BrandingResourceComponent', attributes: { resource_key: 'look' } };
    expect(toolSettings([brand] as any, FILES).branding_key).toBe('look');
    expect(toolSettings([], FILES)).not.toHaveProperty('branding_key');
  });
});

it('says what a font still needs', () => {
  expect(fontNote('')).toContain('.ttf');
  expect(fontNote('Georgia, serif')).toContain('computers that have this font');
  expect(fontNote('Archivo', { 'Archivo-Regular.ttf': 'Archivo' })).toContain('carry Archivo with them');
});
