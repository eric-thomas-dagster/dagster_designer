import { beforeEach, expect, it, vi } from 'vitest';
const validate = vi.fn();
vi.mock('@/services/api', () => ({ projectsApi: { validate } }));
const { validateProjectOrRollback } = await import('./validateProjectOrRollback');
const undo = vi.fn(async () => undefined);
beforeEach(() => { undo.mockClear(); });

it('takes out the step that breaks the project', async () => {
  validate.mockResolvedValue({ valid: false, error: 'bad', failing_components: ['mine'] });
  expect((await validateProjectOrRollback('p', undo, 'mine')).ok).toBe(false);
  expect(undo).toHaveBeenCalledTimes(1);
});
it('leaves a step alone when another one is the problem', async () => {
  validate.mockResolvedValue({ valid: false, error: 'bad', failing_components: ['other'] });
  expect(await validateProjectOrRollback('p', undo, 'mine')).toEqual({ ok: true, othersBroken: ['other'] });
  expect(undo).not.toHaveBeenCalled();
});
it('undoes the change when nothing is named', async () => {
  validate.mockResolvedValue({ valid: false, error: 'bad', failing_components: [] });
  expect((await validateProjectOrRollback('p', undo, 'mine')).ok).toBe(false);
  expect(undo).toHaveBeenCalledTimes(1);
});
