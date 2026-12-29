import { describe, expect, it } from 'vitest';
import { toolsAfterSignIn, toolWords } from './toolChoice';

describe('the tools of a service you sign in to', () => {
  it('names them in words', () => {
    expect([toolWords('list_calendars'), toolWords('notion-search'), toolWords('makeVideo')]).toEqual(['List calendars', 'Notion search', 'Make Video']);
  });
  it('starts with all of them, and keeps what was left out when signing in again', () => {
    expect(toolsAfterSignIn(['a', 'b'])).toEqual(['a', 'b']);
    expect(toolsAfterSignIn(['a', 'b', 'new'], ['a', 'b'], ['a'])).toEqual(['a', 'new']);
    expect(toolsAfterSignIn(['b'], ['a', 'b'], ['a'])).toEqual(['b']);
  });
});
