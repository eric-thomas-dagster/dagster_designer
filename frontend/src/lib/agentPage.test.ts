import { expect, test } from 'vitest';
import { agentPage, type PageOf } from './agentPage';

const steps = [
  { id: 'answer', op: 'claude_code', system_prompt: 'Be kind to <Ann>', source: 'source', mcp_servers: [{ server_resource_key: 'help_docs' }, { command: '/Users/ann/run --token=abc123' }, { url: 'https://x.example/?key=abc123' }] },
  { id: 'approval', op: 'approve', source: 'answer', approval_dir: '/Users/ann/approvals' },
  { id: 'send', op: 'llm_call', source: 'approval', api_key_env_var: 'SECRET_KEY' },
];
const of = (include: Partial<PageOf['include']> = {}): PageOf => ({
  name: 'Inbox', attributes: { steps, policy: { env: { allow: ['SECRET_KEY'] } } }, components: [], limits: true, days: 30, rated: { good: 1, of: 2 },
  runs: [{ run_id: 'r', at: Date.now() / 1000, ok: true, cost: 0.03, seconds: 60, tokens: 5, cost_known: true, steps: {} }],
  last: { at: 1, run_id: 'r', steps: { answer: { state: 'done', text: 'Draft <script>alert(1)</script> ![x](https://track.example/p.png)' }, send: { state: 'done', text: 'Sent to Bob', cut: true } } as any },
  include: { numbers: true, answers: false, instructions: false, ...include },
});

test('the page says how it works, and leaves out what was not asked for', async () => {
  const page = await agentPage(of());
  for (const has of ['Inbox', 'Help docs', '$0.03', '1 of 2', 'Send, at “Approval”', '<svg']) expect(page).toContain(has);
  for (const no of ['Bob', 'Ann', 'ann', 'abc123', 'SECRET_KEY', 'example']) expect(page).not.toContain(no);
});

test('answers and instructions come along when asked, and cannot run or load anything', async () => {
  const page = await agentPage(of({ answers: true, instructions: true, numbers: false }));
  for (const has of ['Sent to Bob', 'This is only the start of it.', 'Be kind to &lt;Ann&gt;', "default-src 'none'"]) expect(page).toContain(has);
  for (const no of ['<script>', 'track.example', 'our own Claude']) expect(page).not.toContain(no);
  expect(page).not.toContain('$0.03');
  expect(page.indexOf('Sent to Bob')).toBeLessThan(page.indexOf('Draft'));
});
