import { expect, it } from 'vitest';
import { checkWord, classifyStatus, resultOf } from './status';

it('says a check that ran and one that could not run differently', () => {
  expect(['pass', 'SUCCEEDED', 'fail', 'FAILED', 'error', 'EXECUTION_FAILED', 'warn', 'skipped', 'IN_PROGRESS', null].map(checkWord)).toEqual([
    'Passed', 'Passed', "Didn't pass", "Didn't pass", "Couldn't run", "Couldn't run", 'Warning', 'Skipped', 'Running', 'Not run yet']);
  expect(classifyStatus('execution_failed')).toBe('failure');
});

it('does not call a check that is still running passed, or something to look at', () => {
  expect(resultOf({ status: 'in_progress' })).toEqual({ word: 'Running', look: false });
});

it('points out a number outside what was expected, also when the check passed', () => {
  expect(resultOf({ status: 'pass', value: 9, expected_min: 1, expected_max: 5 })).toEqual({ word: 'Unusual number', look: true });
  expect(resultOf({ status: 'pass', value: 3, expected_min: 1, expected_max: 5 })).toEqual({ word: 'Passed', look: false });
  expect(resultOf({ status: 'fail', value: 9, expected_min: 1, expected_max: 5 }).word).toBe("Didn't pass");
});
