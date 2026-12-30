// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { takeWantedSkill } from '@/lib/agentLink';
import { startWalkthrough, WalkthroughHost } from './WalkthroughHost';

afterEach(cleanup);
const files = import.meta.glob(['../../public/walkthrough/script.js', '../../public/walkthrough/index.html'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const shots = Object.keys(import.meta.glob('../../public/walkthrough/shots/*.webp'));
const read = (name: string) => files[`../../public/walkthrough/${name}`];

it('has every picture it shows, and says every line once', () => {
  const film = JSON.parse(read('script.js').split('window.WALKTHROUGH =')[1]);
  const lines = film.flatMap((c: any) => c.lines);
  expect(new Set(lines.map((l: any) => l.id)).size).toBe(lines.length);
  const page = read('index.html');
  for (const l of lines) {
    if (l.card) expect(page).toContain(`id="${l.card}" class="card`);
    for (const x of [l, ...(l.then ?? [])]) if (x.shot) expect(shots).toContain(`../../public/walkthrough/shots/${x.shot}.webp`);
    const at = (l.then ?? []).map((x: any) => x.at);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  }
});

it('opens over the app, and its last button brings over a skill', () => {
  render(<WalkthroughHost />);
  expect(screen.queryByTitle(/Walkthrough/)).toBeNull();
  act(() => startWalkthrough());
  const film = screen.getByTitle(/Walkthrough/) as HTMLIFrameElement;
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: { walkthrough: 'skill' }, source: window })); });
  screen.getByTitle(/Walkthrough/); // someone else said it
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: { walkthrough: 'skill' }, source: film.contentWindow })); });
  expect(screen.queryByTitle(/Walkthrough/)).toBeNull();
  expect(takeWantedSkill()).toBe(true);
});
