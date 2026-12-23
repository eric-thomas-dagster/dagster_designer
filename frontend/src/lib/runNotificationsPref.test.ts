import { expect, it } from 'vitest';
import { shouldNotify } from './runNotificationsPref';

it('notifies for the runs the person asked about', () => {
  expect(shouldNotify('SUCCESS', 'all')).toBe(true);
  expect(shouldNotify('FAILURE', 'failures')).toBe(true);
  expect(shouldNotify('SUCCESS', 'failures')).toBe(false);
  expect(shouldNotify('FAILURE', 'off')).toBe(false);
});
