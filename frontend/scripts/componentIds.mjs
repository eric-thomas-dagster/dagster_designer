// Writes src/lib/componentIds.json: the library's parts whose id isn't what their class name's words give.
//   node scripts/componentIds.mjs <the library's manifest.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { idFromWords } from '../src/lib/componentId.ts';

const { components } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const irregular = components
  .map((c) => [c.component_type.split('.').pop(), c.id])
  .filter(([cls, id]) => idFromWords(cls) !== id)
  .sort(([a], [b]) => (a < b ? -1 : 1));
writeFileSync(new URL('../src/lib/componentIds.json', import.meta.url), JSON.stringify(Object.fromEntries(irregular), null, 2) + '\n');
console.log(`${irregular.length} of ${components.length} parts are irregular`);
