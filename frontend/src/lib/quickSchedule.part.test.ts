import { expect, it } from 'vitest';
import { describeWhen, whenOf } from './quickSchedule';

it.each([
  ['0-59/10 * * * *', 'Runs every 10 minutes'],
  ['8-59/10 * * * *', 'Runs every 10 minutes, starting at :08'],
  ['5/15 * * * *', 'Runs every 15 minutes, starting at :05'],
  ['12-59/10 * * * *', 'Runs every 10 minutes from :12 to :52 of each hour'],
  ['50-59/10 * * * *', 'Runs on the cron schedule "50-59/10 * * * *"'],
])('puts the staggered schedule %s into words', (cron, words) => {
  expect(describeWhen(whenOf(cron))).toBe(words);
});
