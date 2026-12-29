import { describe, expect, it } from 'vitest';
import type { Step } from './agentFlow';
import { agentFrom, mergesIn, writesTo } from './claudeTask';
import { doneBy } from './doneBy';
import { whenOf } from './quickSchedule';
import { leftToSet } from './taskSetup';

const PROMPT = 'Read my Google Calendar and Google Drive notes. Build the demo with uv run dg check, commit to a branch claude/demo and open a PR against main. Then merge the PR to main. Deploy with DEPLOY_TOKEN. Create a Gmail draft and send a mobile push. If a Slack connector is available, DM me.';
const made = (more = {}) => agentFrom({ name: 'Demo', prompt: PROMPT, daily: false, scheduled: false, when: whenOf('0 7 * * *'), timezone: 'UTC', today: '2026-12-29', way: 'claude', repository: 'acme/demos', connectors: [{ id: 'mcp__claude_ai_Google_Drive', name: 'Google Drive', state: 'ready', tools: ['search_files', 'trash_file'] }], ...more }).settings.steps[0] as Step;
const byId = (step: Step, known = {}) => Object.fromEntries(leftToSet(step, { servers: [], keys: [], connectors: [{ id: 'mcp__claude_ai_Google_Drive', name: 'Google Drive', state: 'ready', tools: ['search_files', 'trash_file'] }], found: { uv: false }, ...known }).map((l) => [l.id, l]));

describe('what a brought-over task needs', () => {
  it('lists it all, with what sets it up', () => {
    const got = byId(made());
    expect(Object.fromEntries(Object.entries(got).map(([k, l]) => [k, l.state]))).toEqual({ calendar: 'todo', drive: 'done', gmail: 'todo', slack: 'know', place: 'todo', 'key:DEPLOY_TOKEN': 'todo', 'program:uv': 'todo', push: 'know' });
    expect(got.gmail.by).toMatchObject({ kind: 'account', form: 'gmail_sign_in', changes: true });
    expect(got.calendar.by).toMatchObject({ form: 'google_calendar_sign_in', changes: false });
  });
  it('starts with what is left, and on GitHub for pull requests', () => {
    const list = leftToSet(made({ repository: null }), { servers: [], keys: [] });
    const states = list.map((l) => l.state);
    expect(states).toEqual([...states].sort((a, b) => ['todo', 'done', 'know'].indexOf(a) - ['todo', 'done', 'know'].indexOf(b)));
    expect(list.find((l) => l.id === 'place')).toMatchObject({ label: 'GitHub', text: 'Fill in the GitHub repository it works in, like my-company/briefs.' });
  });
  it('is done once it is set up', () => {
    const step = { ...made(), github_resource_key: 'github', mcp_servers: [{ server_resource_key: 'cal' }, { server_resource_key: 'mail' }] } as Step;
    const server = (name: string, form: string) => ({ name, form, sign_in: null }) as any;
    const got = byId(step, { servers: [server('cal', 'google_calendar_sign_in'), server('mail', 'gmail_sign_in')], keys: [{ name: 'DEPLOY_TOKEN', filled_in: true }], found: { uv: true } });
    expect(Object.values(got).filter((l) => l.state === 'todo')).toEqual([]);
    expect(got.place.text).toContain('merge its own');
    expect(byId({ ...step, repository_pull_requests: undefined } as Step).place).toMatchObject({ state: 'todo' });
  });
  it('says when a GitHub key isn’t needed', () => {
    const step = { ...made(), env_vars: ['GH_TOKEN'] } as Step;
    expect(byId(step)['key:GH_TOKEN'].text).toContain('work without this');
    expect(byId({ ...step, repository: undefined, working_directory: 'C:/x' } as Step)['key:GH_TOKEN'].text).toContain('paste it here');
  });
  it('says when it may only look and has to write', () => {
    const gmail = { id: 'mcp__claude_ai_Gmail', name: 'Gmail', state: 'ready', tools: ['search_threads', 'create_draft', 'send_message', 'delete_draft'] } as any;
    expect(byId(made({ connectors: [gmail] }), { connectors: [gmail] }).gmail.state).toBe('done'); // brought over with drafts
    const step = { ...made(), allowed_tools: ['mcp__claude_ai_Gmail__search_threads'] } as Step;
    const got = byId(step, { connectors: [gmail] }).gmail;
    expect(got).toMatchObject({ state: 'todo', by: { kind: 'change', words: 'Let it write drafts' } });
    const now = { ...step, ...(got.by as any).change } as Step;
    expect(now.allowed_tools).toContain('mcp__claude_ai_Gmail__create_draft');
    expect(JSON.stringify(now.allowed_tools)).not.toMatch(/send_message|delete_draft/);
    expect(byId(now, { connectors: [gmail] }).gmail.state).toBe('done');
  });
  it('asks to tick an account that is there', () => {
    const servers = [{ name: 'cal', form: 'google_calendar_sign_in', sign_in: null }] as any;
    expect(byId(made(), { servers }).calendar).toMatchObject({ state: 'todo', text: 'Tick the account it may use.' });
  });
  it('follows it to another AI', () => {
    expect(byId(doneBy(made(), 'codex').step).drive.state).toBe('todo'); // was connected to Claude only
    expect(byId(doneBy(made(), 'tool_use_loop').step)).not.toHaveProperty('place');
  });
  it('reads from the words whether it merges and writes', () => {
    expect([mergesIn(PROMPT), mergesIn('Open a pull request and stop.'), mergesIn('Do not open a report.'), mergesIn('Merge the two tables.')]).toEqual(['merge', 'open', null, null]);
    expect(mergesIn('Commit directly to main and push. Do not open a PR for the brief.')).toBeNull();
    expect([writesTo('calendar', 'Create a busy block on the other calendar.'), writesTo('calendar', 'Read my calendar.'), writesTo('drive', 'Create a file.')]).toEqual([true, false, false]);
  });
});
