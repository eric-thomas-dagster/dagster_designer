import { describe, expect, it } from 'vitest';
import { accountOf, buildNarrated, buildShorts, categoriesOf, findTemplates, narratedProblem, openAiKeyOf, listenerFor, shortsProblem, TEMPLATES, templatesWith, videosIn, type NarratedForm, type ShortsForm } from './templates';
import { flowProblem } from './agentFlow';
import { AGENT_TEMPLATES, allTemplates, pullsTool, readAgentTemplates, startFrom } from './agentStarters';
import { mediaIn } from './mediaFiles';

const openai = { connection: '', provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
const shorts: ShortsForm = { from: 'file', path: 'C:\\v\\talk.mp4', type: 'mp4', lookingFor: ' funny bits ', count: 3, length: 1, shape: '9:16', fit: 'whole', captions: true, title: true, outputDir: 'shorts', model: openai, listener: 'openai', speechKey: 'OPENAI_API_KEY' };
const narrated: NarratedForm = { from: 'text', text: 'We shipped it.', step: '', style: '', scenes: 4, shape: '9:16', voice: 'nova', outputDir: 'out/', model: openai, footageKey: 'GEMINI_API_KEY', speechKey: 'OPENAI_API_KEY' };

describe('templates', () => {
  it('are found by what they are for', () => {
    expect(TEMPLATES.length).toBeGreaterThan(50);
    expect(findTemplates('podcast captions', null).map((t) => t.id)).toEqual(['shorts']);
    expect(findTemplates('clean spreadsheet', null).map((t) => t.kind)).toContain('pipeline');
    expect(findTemplates('video', 'Documents and web pages')).toEqual([]);
    expect(findTemplates('cv', null).map((t) => t.id)).toEqual(['resumes', 'resume']);
    expect(new Set(TEMPLATES.map((t) => `${t.kind}-${t.id}`)).size).toBe(TEMPLATES.length);
  });
  it('shorts: each step reads the one before it', () => {
    const items = buildShorts(shorts, 'talk', []);
    expect(items.map((i) => i.component_id)).toEqual(['file_lister', 'litellm_audio_transcription', 'video_moment_picker', 'video_clip_maker']);
    items.slice(1).forEach((item, i) => expect(item.attributes.upstream_asset_key).toBe(items[i].attributes.asset_name));
    expect(items[0].attributes.path).toBe('C:\\v\\talk.mp4');
    expect(items[2].attributes).toMatchObject({ looking_for: 'funny bits', moments_per_video: 3, shortest_seconds: 15, longest_seconds: 60, model: 'gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' });
    expect(items[3].attributes).toMatchObject({ fit: 'whole', captions: true, title_seconds: 3 });
  });
  it('shorts need no OpenAI: this computer or another service can listen', () => {
    const claude = { ...openai, provider: 'anthropic', model: 'claude-sonnet-5-6', apiKeyEnvVar: 'ANTHROPIC_API_KEY' };
    expect([listenerFor(claude), listenerFor(openai)]).toEqual(['local', 'openai']);
    const here = { ...shorts, model: claude, listener: 'local' as const, speechKey: '' };
    expect(shortsProblem(here)).toBeNull();
    const [, transcript, moments] = buildShorts(here, 'talk', []);
    expect(transcript).toMatchObject({ component_id: 'audio_transcriber', attributes: { upstream_asset_key: 'talk_videos', segments_column: 'segments' } });
    expect(JSON.stringify(buildShorts(here, 'talk', []))).not.toMatch(/OPENAI/);
    expect(moments.attributes.api_key_env_var).toBe('ANTHROPIC_API_KEY');
    expect(shortsProblem({ ...here, listener: 'groq' })).toMatch(/Groq/);
    expect(buildShorts({ ...here, listener: 'mistral', speechKey: 'M' }, 'talk', [])[1].attributes).toMatchObject({ model: 'mistral/voxtral-mini-latest', api_key_env_var: 'M' });
  });
  it('takes every video in a folder, however its ending is written', () => {
    expect(videosIn('C:\\v\\', 'mp4')).toBe('C:\\v/*.[mM][pP]4');
  });
  it('uses the key of a connection these steps cannot take as it is', () => {
    const components = [
      { component_type: 'x.OpenAIResourceComponent', attributes: { resource_key: 'ai', api_key_env_var: 'TEAM_KEY' } },
      { component_type: 'x.LiteLLMResourceComponent', attributes: { resource_key: 'any' } },
    ];
    expect(accountOf(components, { ...openai, connection: 'ai' })).toEqual({ api_key_env_var: 'TEAM_KEY' });
    expect(accountOf(components, { ...openai, connection: 'any' })).toEqual({ resource_key: 'any' });
    expect(openAiKeyOf(components, { ...openai, connection: 'ai' })).toBe('TEAM_KEY');
    expect(openAiKeyOf([], { ...openai, provider: 'mistral', apiKeyEnvVar: 'MISTRAL_API_KEY' })).toBeUndefined();
  });
  it('narrated: footage and voice both come from the scenes, and the video joins them', () => {
    const by = Object.fromEntries(buildNarrated({ ...narrated, model: { ...openai, provider: 'mistral', model: 'mistral-small-latest', apiKeyEnvVar: 'MISTRAL_API_KEY' } }, 'news').map((i) => [i.component_id, i.attributes]));
    expect(by.agentic_pipeline.steps[0]).toMatchObject({ id: 'script', model: 'mistral/mistral-small-latest', api_key_env_var: 'MISTRAL_API_KEY' });
    expect(by.agentic_pipeline.steps[0].prompt_template).toContain('EXACTLY 4 scenes');
    expect(by.agent_result_to_dataframe.upstream_asset_key).toBe('news_script');
    expect([by.veo_video_generation.upstream_asset_key, by.litellm_text_to_speech.upstream_asset_key]).toEqual(['news_scenes', 'news_scenes']);
    expect(by.video_compose).toMatchObject({ upstream_asset_key: 'news_footage', audio_asset_key: 'news_voice', output_dir: 'out' });
  });
  it('agents: every step reads something that is there', () => {
    // These have to be told where to look, or in which channel. The ones about runs get their tool when they are opened.
    for (const s of AGENT_TEMPLATES.filter((t) => !['documents', 'slack', 'ask_data'].includes(t.id) && !t.runs && !t.pulls)) expect(flowProblem(startFrom(s, openai)), s.id).toBeNull();
  });
  it('agents that read pull requests can only read, in the repository that starts them', () => {
    const source = { kind: 'event', event: 'github', settings: { resource_key: 'gh', repo: 'shop/site' } };
    const { name, settings } = pullsTool([{ attributes: { resource_key: 'pull_requests' } }], source);
    expect(name).toBe('pull_requests_2');
    expect(settings).toMatchObject({ repo: 'shop/site', connection_resource_key: 'gh', mcp_server_resource_key: name });
    expect(settings!.allow).toEqual(['get_pull_request', 'assess_pull_request', 'list_files', 'read_file']);
    expect(pullsTool([], { kind: 'literal', text: 'hi' }).settings).toBeNull();
  });
  it('says what is missing', () => {
    expect(shortsProblem(shorts)).toBeNull();
    expect(shortsProblem({ ...shorts, path: ' ' })).toBe('Choose a video.');
    expect(narratedProblem({ ...narrated, from: 'step' })).toBe('Choose what to read.');
    expect(narratedProblem({ ...narrated, footageKey: '' })).toMatch(/Gemini/);
  });
});

describe('mediaIn', () => {
  it('takes what the step made, not what it was given', () => {
    const rows = [{ local_path: 'C:\\v\\talk.mp4', title: 'One', clip_path: 'C:\\s\\one.mp4' }, { local_path: 'C:\\v\\talk.mp4', title: 'Two', clip_path: null }];
    expect(mediaIn({ columns: ['local_path', 'title', 'clip_path'], rows })).toEqual([{ path: 'C:\\s\\one.mp4', kind: 'video', name: 'One' }]);
    for (const a of ['talk.mp4', 'https://example.com/talk.mp4', 's3://talks/talk.mp4']) expect(mediaIn({ columns: ['a'], rows: [{ a }] })).toEqual([]);
    expect(mediaIn({ columns: ['a'], rows: [{ a: 'story/voice\\scene_0.mp3' }] })).toEqual([{ path: 'story/voice\\scene_0.mp3', kind: 'audio', name: 'scene_0.mp3' }]);
    expect(mediaIn(null, { output_dir: '/o', video_path: '/o/video.mp4' })).toEqual([{ path: '/o/video.mp4', kind: 'video', name: 'video.mp4' }]);
  });
});

describe('chat bots', () => {
  it("open in Designer's own form, also when the library has an older one of the same name", () => {
    const older = readAgentTemplates({ templates: [{ ...AGENT_TEMPLATES.find((t) => t.id === 'slack')!, title: 'Older', chat: undefined }, { ...AGENT_TEMPLATES.find((t) => t.id === 'invoice')!, title: 'Newer' }] });
    const all = allTemplates(older);
    expect(all.slice(0, 2).map((t) => [t.id, t.title, t.chat])).toEqual([['slack', 'Build a chat bot', true], ['ask_data', 'Ask your data', true]]);
    expect(all.find((t) => t.id === 'invoice')?.title).toBe('Newer');
    expect([all.length, new Set(all.map((t) => t.id)).size]).toEqual([AGENT_TEMPLATES.length, AGENT_TEMPLATES.length]);
  });
});

describe('templates from the component library', () => {
  const good = { id: 'a', title: 'A', description: 'Does a.', name: 'a', category: 'Games', settings: { source: { kind: 'literal', text: 'x' }, steps: [{ id: 's', op: 'llm_call', model: '', source: 'source', system_prompt: 'Go.' }] } };
  it('leaves out what this version cannot open', () => {
    const read = readAgentTemplates({ templates: [good, good, { ...good, id: 'b', settings: { ...good.settings, steps: [{ id: 's', op: 'time_travel' }] } }, { ...good, id: 'c', settings: {} }, null as never] });
    expect(read.map((t) => t.id)).toEqual(['a']);
    expect(read[0].settings.outputs).toEqual({ assets: ['s'] });
    for (const nothing of [null, undefined, {} as never]) expect(readAgentTemplates(nothing)).toEqual([]);
  });
  it('shows a new kind after the ones it knows', () => {
    const all = templatesWith(readAgentTemplates({ templates: [{ ...good, id: 'z', category: undefined }, good] }));
    expect(categoriesOf(all).slice(-2)).toEqual(['Games', 'More']);
    expect(findTemplates('', 'Games', all).map((t) => t.id)).toEqual(['a']);
  });

  it('finds a template in the words people type', () => {
    expect(findTemplates('hack my website', null).map((t) => t.id)).toContain('website_check');
    expect(findTemplates('sync my calendars?', null).map((t) => t.id)).toContain('calendars_in_step');
    expect(findTemplates('hack my toaster', null)).toEqual([]);
    expect(findTemplates('my', null).length).toBeGreaterThan(0);
  });
});
