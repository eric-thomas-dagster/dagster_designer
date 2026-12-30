import { expect, it } from 'vitest';
import { examplePath } from './platform';

it('writes an example path the way each computer does', () => {
  expect(examplePath('exports/a.csv', 'windows')).toBe('C:\\Users\\me\\exports\\a.csv');
  expect(examplePath('exports/a.csv', 'mac')).toBe('/Users/me/exports/a.csv');
  expect(examplePath('exports/a.csv', 'other')).toBe('/home/me/exports/a.csv');
});
