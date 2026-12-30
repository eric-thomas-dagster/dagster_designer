import { describe, expect, it } from 'vitest';
import { HERE, isSaved, keyIsForAnother, KEY_CHOICES, missing, sharedChoice, startFrom } from './keyChoice';

const google = 'https://generativelanguage.googleapis.com/v1beta/openai';
const gemini = { local_available: true, local_base_url: google, local_model: 'gemini-4-neon', local_api_key_configured: true };
const ollama = { local_available: true, local_base_url: 'http://localhost:11434', local_model: 'llama3.1', local_api_key_configured: false };

describe('the AI service buttons in Settings', () => {
  it('offers every service by name', () => expect(KEY_CHOICES).toEqual(['OpenAI', 'Claude', 'Gemini', 'Mistral', 'NVIDIA', 'Grok', 'OpenRouter', HERE]));
  it('knows which one is saved', () => {
    expect([sharedChoice(gemini), sharedChoice(ollama), sharedChoice(null)]).toEqual(['Gemini', HERE, null]);
    expect([isSaved('Gemini', gemini), isSaved('Grok', gemini), isSaved('OpenAI', { openai_available: true })]).toEqual([true, false, true]);
  });
  it('starts from what is saved, or from the service’s own address', () => {
    expect(startFrom('Gemini', gemini)).toEqual({ url: google, model: 'gemini-4-neon' });
    expect(startFrom('Grok', gemini).url).toContain('api.grok.com');
    expect(startFrom(HERE, gemini)).toEqual({ url: '', model: '' });
    expect(startFrom('OpenAI', gemini).url).toBe(google); // looking at another service changes nothing
  });
  it('never sends one service’s key to another', () => {
    expect(keyIsForAnother('https://api.grok.com/v1', gemini)).toBe(true);
    expect(keyIsForAnother(`${google}/`, gemini)).toBe(false);
    expect(keyIsForAnother('https://api.grok.com/v1', ollama)).toBe(false);
  });
  it('says what is still missing', () => {
    expect(missing('Gemini', google, '', null)).toBe('key');
    expect(missing('Gemini', google, 'k', null)).toBeNull();
    expect(missing('Gemini', google, '', gemini)).toBeNull();
    expect(missing('Grok', 'https://api.grok.com/v1', '', gemini)).toBe('key');
    expect(missing(HERE, '', '', gemini)).toBe('address');
    expect(missing(HERE, 'http://localhost:11434', '', gemini)).toBeNull();
  });
});
