import { describe, expect, it } from 'vitest';
import { buildNavGroups, NAV_META } from './simpleMode';
import { SHORTCUTS, TAB_SHORTCUT_ORDER, cycleTab, isTypingTarget, keyParts, shortcutForEvent, type KeyLike } from './shortcuts';

const ev = (key: string, o: Partial<KeyLike> = {}): KeyLike => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });

describe('shortcutForEvent', () => {
  it('uses Cmd on a Mac and Ctrl elsewhere', () => {
    expect(shortcutForEvent(ev('k', { metaKey: true }), true)?.action).toBe('app:search');
    expect(shortcutForEvent(ev('k', { ctrlKey: true }), false)?.action).toBe('app:search');
    expect(shortcutForEvent(ev('k', { ctrlKey: true }), true)).toBeNull();
    expect(shortcutForEvent(ev('k', { metaKey: true }), false)).toBeNull();
  });
  it('maps digits to the tabs in menu order', () => {
    expect(shortcutForEvent(ev('1', { ctrlKey: true }), false)?.action).toBe('view:home');
    expect(shortcutForEvent(ev('2', { ctrlKey: true }), false)?.action).toBe('view:assets');
    expect(shortcutForEvent(ev('9', { ctrlKey: true }), false)?.action).toBe('view:primitives');
  });
  it('numbers the sidebar from the top, with the names it shows', () => {
    const items = Object.keys(NAV_META).map((value) => ({ value, label: value }));
    const sidebar = buildNavGroups(items, { simple: true, showAdvanced: false }).flatMap((g) => g.items);
    const byId = new Map(sidebar.map((i) => [i.value, i.label]));
    expect(TAB_SHORTCUT_ORDER.map(([id]) => byId.get(id))).toEqual(TAB_SHORTCUT_ORDER.map(([, label]) => label));
  });
  it('does not fire a plain shortcut when shift is also held', () => {
    expect(shortcutForEvent(ev('n', { ctrlKey: true, shiftKey: true }), false)).toBeNull();
    expect(shortcutForEvent(ev('n', { ctrlKey: true }), false)?.action).toBe('project:new');
  });
  it('treats ? as typed with shift', () => {
    expect(shortcutForEvent(ev('?', { shiftKey: true }), false)?.action).toBe('help:shortcuts');
  });
  it('needs alt for section cycling', () => {
    expect(shortcutForEvent(ev('ArrowRight', { ctrlKey: true, altKey: true }), false)?.action).toBe('view:next');
    expect(shortcutForEvent(ev('ArrowRight', { ctrlKey: true }), false)).toBeNull();
  });
  it('has no two shortcuts on the same keys', () => {
    const keys = SHORTCUTS.map((s) => s.keys);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('keyParts', () => {
  it('renders Mac symbols and Windows words', () => {
    expect(keyParts('mod+alt+ArrowRight', true)).toEqual(['⌘', '⌥', '→']);
    expect(keyParts('mod+k', false)).toEqual(['Ctrl', 'K']);
    expect(keyParts('?', false)).toEqual(['?']);
  });
});

describe('isTypingTarget', () => {
  it('is true for inputs and false for buttons', () => {
    const el = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable }) as unknown as EventTarget;
    expect(isTypingTarget(el('INPUT'))).toBe(true);
    expect(isTypingTarget(el('TEXTAREA'))).toBe(true);
    expect(isTypingTarget(el('DIV', true))).toBe(true);
    expect(isTypingTarget(el('BUTTON'))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe('cycleTab', () => {
  const order = ['a', 'b', 'c'];
  it('wraps both ways', () => {
    expect(cycleTab(order, 'c', 1)).toBe('a');
    expect(cycleTab(order, 'a', -1)).toBe('c');
  });
  it('skips hidden tabs and recovers from an unknown current tab', () => {
    expect(cycleTab(order, 'a', 1, new Set(['b']))).toBe('c');
    expect(cycleTab(order, 'code', 1)).toBe('a');
  });
});
