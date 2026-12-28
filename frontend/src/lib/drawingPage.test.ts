// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { wayOut } from './drawingPage';

describe('the way out of a drawing', () => {
  afterEach(() => { document.body.innerHTML = ''; });
  it('is anything pressed in the menu or the top bar, but not what only folds the menu', () => {
    document.body.innerHTML = `<nav data-app-frame><button id="map"><span id="word">Map</span></button><div id="strip"></div><button id="fold" data-stays></button></nav>
      <header data-app-frame><a id="project"></a></header><button id="elsewhere"></button>`;
    const at = (id: string) => wayOut(document.getElementById(id))?.id;
    expect([at('word'), at('project')]).toEqual(['map', 'project']);
    expect([at('strip'), at('fold'), at('elsewhere')]).toEqual([undefined, undefined, undefined]);
  });
});
