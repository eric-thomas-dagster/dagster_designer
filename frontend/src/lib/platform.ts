/** What the page can tell about the computer it is on, for hints. */
const name = typeof navigator !== 'undefined' ? navigator.platform : '';
export const IS_MAC = /Mac/i.test(name);
const IS_WINDOWS = /Win/i.test(name);

/** An example of a path as this computer writes it: "exports/a.csv" -> "C:\Users\me\exports\a.csv" or "/Users/me/exports/a.csv". */
export function examplePath(inHome: string, on: 'windows' | 'mac' | 'other' = IS_WINDOWS ? 'windows' : IS_MAC ? 'mac' : 'other'): string {
  if (on === 'windows') return `C:\\Users\\me\\${inHome.split('/').join('\\')}`;
  return `${on === 'mac' ? '/Users' : '/home'}/me/${inHome}`;
}
