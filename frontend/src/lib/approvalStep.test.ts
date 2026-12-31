import { expect, it } from 'vitest';
import { approvalStep, approvalWords, askedIn, neededFor, settledFor } from './approvalStep';

const node = (id: string, asset_key: string) => ({ id, type: 'asset', data: { asset_key } });
const project = { graph: { nodes: [node('1', 'report'), node('2', 'mail'), node('3', 'other')], edges: [{ id: 'e', source: '1', target: '2' }] } } as any;

it('asks in Slack and Teams without a folder: a yes runs what comes next, a no runs nothing', () => {
  for (const chat of ['slack_approval_gate', 'teams_approval_gate'])
    expect(approvalStep(chat, 'report', project)).toMatchObject({ asset_name: 'report_approved', target: 'run_request', run_request_mode: 'asset_selection', run_request_on_reject: false, run_request_asset_selection: ['mail'] });
  // Each run asks with a message of its own.
  expect(approvalStep('slack_approval_gate', 'report', project).approval_key_tag).toBe('approval/key');
  expect(approvalStep('slack_approval_gate', 'mail', project)).not.toHaveProperty('run_request_asset_selection');
  expect(approvalStep('email_approval_gate', 'team/report', project)).toEqual({ asset_name: 'report_approved', approval_dir: 'approvals' });
});

it('finds where else an agent asks, by the folder of its questions', () => {
  const gate = (id: string, attributes: any) => ({ id, component_type: 'dagster_community_components.SlackApprovalGateComponent', attributes }) as any;
  const all = [gate('a', { target: 'agentic_pipeline', approval_dir: 'data/x', slack_channel: '#ok' }), gate('b', { target: 'agentic_pipeline', approval_dir: 'data/y' }), gate('c', { target: 'run_request', approval_dir: 'data/x' })];
  expect(askedIn(all, 'data/x')).toEqual([{ id: 'a', chat: 'slack_approval_gate', channel: '#ok' }]);
  expect(askedIn(all, undefined)).toEqual([]);
});

it('asks for a cloud storage connection only when the questions are kept there, and always what runs after a yes', () => {
  expect(settledFor({ target: 'agentic_pipeline', approval_dir: 'data/x' })).toContain('bucket_resource_key');
  expect(settledFor({ target: 'agentic_pipeline', approval_dir: 's3://b/x' })).not.toContain('bucket_resource_key');
  expect(settledFor({ target: 'run_request' })).not.toContain('run_request_asset_selection');
  expect(settledFor({ approval_dir: 'approvals' })).toEqual([]);
});

it('needs to know what runs after a yes, when nothing else hears it', () => {
  const type = 'dagster_community_components.TeamsApprovalGateComponent';
  expect(neededFor(type, { target: 'run_request' })).toEqual(['run_request_asset_selection']);
  expect(neededFor(type, { target: 'run_request', run_request_mode: 'job' })).toEqual([]);
  expect(neededFor(type, { target: 'agentic_pipeline' })).toEqual([]);
  expect(neededFor('dagster_community_components.EmailApprovalGateComponent', { target: 'run_request' })).toEqual([]);
});

it('says in plain words what the form is for, and how people answer', () => {
  expect(approvalWords('dagster_community_components.SlackApprovalGateComponent')).toEqual({ title: 'Ask in Slack', about: 'Posts the question in a Slack channel. The people you name answer by clicking ✅ for yes or ❌ for no under it.' });
  expect(approvalWords('dagster_community_components.SlackApprovalGateComponent', { approve_emoji: '+1' })!.about).not.toContain('✅');
  expect(approvalWords('dagster_community_components.TeamsApprovalGateComponent')!.title).toBe('Ask in Microsoft Teams');
  expect(approvalWords('dagster_community_components.EmailApprovalGateComponent')!.title).toBe('Ask by email');
  expect(approvalWords('dagster_community_components.SlackMessageSendComponent')).toBeUndefined();
});
