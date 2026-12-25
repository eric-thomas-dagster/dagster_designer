/** Ready-made agents: each runs as it is, with sample text to try it on, and every part can be changed. */
import { addFlowStep, STEP_KINDS, withModel } from './agentFlow';
import type { ModelChoice } from '../components/KnowledgeFields';

type Settings = Record<string, any>;

export interface AgentStarter {
  id: string;
  title: string;
  description: string;
  /** What its assets start with, unless the project has one like it. */
  name: string;
  /** It can look at what ran in this project from the start. */
  runs?: boolean;
  settings: Settings;
}

const text = (t: string) => ({ kind: 'literal', text: t });
const flow = (source: Settings, steps: Settings[]): Settings => ({
  source, outputs: { assets: steps.map((s) => s.id) },
  // What the canvas says under each step.
  steps: steps.map(({ id, op, ...rest }) => ({ id, op, description: STEP_KINDS[op].help, ...rest })),
});
const M = { model: '' };

export const AGENT_STARTERS: AgentStarter[] = [
  {
    id: 'documents', title: 'Answer questions from your documents', name: 'doc_answers',
    description: 'Searches your knowledge bases and graphs, then answers with what it found and where.',
    settings: flow(text('How long do refunds take?'), [{
      id: 'answer', op: 'tool_use_loop', ...M, source: 'source', mcp_servers: [],
      system_prompt: "Search for what the question is about, more than once if the first search isn't enough. Answer only from what you find, and say which document it came from. If it isn't there, say so.",
    }]),
  },
  {
    id: 'slack', title: 'Answer questions in Slack', name: 'slack_helper', runs: true,
    description: 'Mention it in a channel and it looks up the answer, then replies under your message.',
    settings: {
      ...flow({ kind: 'slack', channels: [], listens: 'mention' }, [{
        id: 'answer', op: 'tool_use_loop', ...M, source: 'source', mcp_servers: [],
        system_prompt: 'This is a Slack conversation, oldest message first. Answer the last question somebody asked you. Look things up first, more than once if you need to, and answer only from what you find. If it is not there, say so. Keep it short: a few sentences or a short list.',
      }]),
      slack_reply: { step: 'answer' },
    },
  },
  {
    id: 'inbox', title: 'Sort and answer messages', name: 'inbox',
    description: 'Sends each message to the right specialist for a draft reply, then sums up the day.',
    settings: flow(text('My parcel was due on Monday and the tracking page has not changed since.\nI was charged twice for my October subscription.\nThe export button does nothing when I click it.'), [
      {
        id: 'replies', op: 'route', source: 'source', per_item: true, output_join: 'records', router: { ...M },
        specialists: [
          { name: 'orders', description: 'Deliveries, returns, and missing or damaged items.', ...M, system_prompt: 'Draft a short, friendly reply. Say what happens next, and ask for the order number if it is missing.' },
          { name: 'billing', description: 'Charges, refunds, invoices and subscriptions.', ...M, system_prompt: 'Draft a short, friendly reply. Never promise a refund; say that the billing team will check it.' },
          { name: 'technical', description: 'Errors, bugs, and things that do not work.', ...M, system_prompt: 'Draft a short, friendly reply. Suggest one thing to try, and ask for what is needed to look into it.' },
        ],
      },
      { id: 'overview', op: 'synthesize', sources: ['replies'], ...M, system_prompt: 'Write one line per message: what it is about, who handled it, and whether a person should look at it soon. Put the urgent ones first.' },
    ]),
  },
  {
    id: 'summary', title: 'Summarize and list what to do', name: 'notes',
    description: 'Turns a long document or meeting notes into a short summary and a list of tasks.',
    settings: flow(text('Weekly sync, 12 May. The new checkout page went live on Tuesday. Two customers reported slow loading; Priya will look at the image sizes by Friday. Marketing wants the spring campaign moved to 2 June, and Sam agreed to update the calendar. We still need a decision on the support hours.'), [
      { id: 'summary', op: 'llm_call', ...M, source: 'source', system_prompt: 'Summarize this in at most five sentences for someone who was not there. Keep names, dates and numbers exactly as written.' },
      {
        id: 'to_do', op: 'extract', ...M, source: 'source',
        output_schema: {
          type: 'object',
          properties: {
            tasks: { type: 'array', items: { type: 'string' }, description: 'What someone agreed to do, with who and by when' },
            open_questions: { type: 'array', items: { type: 'string' }, description: 'What still has to be decided' },
          },
          required: ['tasks', 'open_questions'],
        },
      },
    ]),
  },
  {
    id: 'feedback', title: 'Find the themes in feedback', name: 'feedback',
    description: 'Reads every comment, groups what people say, and suggests what to fix first.',
    settings: flow(text('Love the new design, but it takes ages to load.\nSupport answered within an hour, great.\nI could not find where to change my password.\nLoading is slow on my phone.\nThe settings page is confusing.'), [
      { id: 'each_comment', op: 'map', ...M, source: 'source', system_prompt: 'In a few words, say what this comment is about and whether it is positive or negative.' },
      { id: 'themes', op: 'synthesize', sources: ['each_comment'], ...M, system_prompt: 'Group these into themes. For each one say how many comments mention it and give one example.' },
      { id: 'suggestions', op: 'llm_call', ...M, source: 'themes', system_prompt: 'Suggest the three things to fix first, each with one sentence on why. Use only what the themes say.' },
    ]),
  },
  {
    id: 'writer', title: 'Write, check and improve', name: 'writer',
    description: 'One model writes a draft, another points out what is weak, and the draft is rewritten.',
    settings: flow(text('An email that tells customers our prices go up by 5% on 1 September. Friendly, honest and short.'), [{
      id: 'draft', op: 'critique_loop', source: 'source', iterations: 1,
      drafter: { ...M, system_prompt: 'Write what is asked for. Plain words, short sentences.' },
      critic: { ...M, system_prompt: 'Read it as the person who will receive it. Point out what is unclear, missing or could annoy them. Be specific.' },
    }]),
  },
  {
    id: 'campaign', title: 'Turn a brief into a campaign', name: 'campaign',
    description: 'Works out the message from a short brief, then writes the posts and an email from it.',
    settings: flow(text('Product: a scheduling app for small dental practices. Goal: 50 trial sign-ups in June. Audience: practice managers who still use paper calendars. Tone: calm and practical.'), [
      { id: 'message', op: 'llm_call', ...M, source: 'source', system_prompt: 'From this brief, write who it is for, the one thing they should remember, and three reasons to believe it. Do not invent facts or numbers.' },
      { id: 'posts', op: 'llm_call', ...M, source: 'message', system_prompt: 'Write three short LinkedIn posts from this, each with a different angle. No hashtags.' },
      { id: 'email', op: 'llm_call', ...M, source: 'message', system_prompt: 'Write one short email from this, with a subject line and one clear thing to do.' },
    ]),
  },
  {
    id: 'debate', title: 'Argue both sides, then decide', name: 'second_opinion',
    description: 'Makes the best case for and against an idea before a judge weighs them up.',
    settings: flow(text('Should our team of eight move from two-week planning to releasing every day?'), [{
      id: 'decision', op: 'debate', source: 'source',
      proposers: [
        { ...M, system_prompt: 'Make the strongest honest case for it in under 200 words.' },
        { ...M, system_prompt: 'Make the strongest honest case against it in under 200 words.' },
      ],
      arbitrator: { ...M, system_prompt: 'Weigh both sides. Pick the stronger one, say why, and name what would change your mind.' },
    }]),
  },
  {
    id: 'health', title: "Check on this project's runs", name: 'health', runs: true,
    description: 'Looks at what ran, what failed and what is out of date, and says what needs attention.',
    settings: flow(text('How did this project do in the last 24 hours, and what needs my attention?'), [{
      id: 'report', op: 'tool_use_loop', ...M, source: 'source', mcp_servers: [],
      system_prompt: 'Look at the recent runs and the failures. For each failure, read its log and explain the likely cause in plain words, with one thing to try. Mention what is out of date. If all is well, say so in one sentence. Ignore the run that is asking.',
    }]),
  },
];

/** One agent that works it out by itself: a goal, and what it can look things up in. */
export const ONE_AGENT: AgentStarter = {
  id: 'one', title: 'One agent', name: 'my_agent',
  description: 'Give it a goal and the things it can use. It decides what to do and in what order.',
  settings: flow(text(''), [{ id: 'answer', op: 'tool_use_loop', ...M, source: 'source', mcp_servers: [], system_prompt: '' }]),
};

/** Whether it's one agent deciding for itself, and not steps in a set order. */
export const isOneAgent = (s: AgentStarter): boolean => s.settings.steps.length === 1 && s.settings.steps[0].op === 'tool_use_loop';

/** Starting from nothing: one step that answers. */
export const EMPTY_AGENT: AgentStarter = {
  id: 'empty', title: 'A pipeline of steps', name: 'my_pipeline',
  description: 'You choose the steps and their order, so it works the same way every time.',
  settings: addFlowStep({ source: text(''), outputs: { assets: [] } }, 'llm_call'),
};

export const startFrom = (starter: AgentStarter, model: ModelChoice): Settings => withModel(starter.settings, model);
