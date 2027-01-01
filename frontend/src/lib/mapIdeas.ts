/** The ideas for a simpler project, in words. */
import type { MapIdea } from '@/services/api';
import { howLong } from './lateData';
import { stepTitle } from './stepTitle';

export interface Told { id: string; title: string; text: string }

const list = (all: string[]) => (all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`);

export function tell(i: MapIdea): Told {
  const step = stepTitle(i.kind === 'slow' ? i.step.split('__').pop()! : i.step);
  if (i.kind === 'unused') return {
    id: `unused:${i.component}:${i.step}`, title: `Nothing uses the rows of ${step}`,
    text: `It reads them, and no later step or table in this project takes them. You could probably remove it, unless it is there to make sure the data can be read.`,
  };
  if (i.kind === 'twice') {
    const inOne = new Set(i.places.map((p) => p.component)).size === 1;
    const names = i.places.map((p) => (inOne || p.step === p.component ? stepTitle(p.step) : `${stepTitle(p.step)} in ${stepTitle(p.component)}`));
    return {
      id: `twice:${i.places.map((p) => `${p.component}.${p.step}`).join('|')}`, title: `${i.what[0].toUpperCase()}${i.what.slice(1)} is read ${i.places.length === 2 ? 'twice' : `${i.places.length} times`}`,
      text: `By ${list(names)}. Reading it once and sharing the rows is faster, unless it changes in between.`,
    };
  }
  return {
    id: `slow:${i.step}`, title: `${step} takes most of the time`,
    text: `${howLong(i.seconds)} of the ${howLong(i.total)} the last run’s steps took together. To make it faster, start there.`,
  };
}
