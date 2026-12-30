/** The AI steps name the same setting differently: OpenAI's step has `model` and `api_key`, Gemini's `text_model` and `api_key_env_var`. A step
 * refuses a name it doesn't have, and then the project doesn't load. So the panel takes the names from the step's own definition. */
type Settings = Record<string, any>;

const NAMES = { model: ['model', 'text_model'], key: ['api_key', 'api_key_env_var'], maxTokens: ['max_tokens', 'max_output_tokens'] };
type Setting = keyof typeof NAMES;

export function settingNames(properties: Settings | undefined, attributes: Settings): Record<Setting, string> {
  const name = (of: Setting) => NAMES[of].find((n) => properties?.[n]) ?? NAMES[of].find((n) => n in attributes) ?? NAMES[of][0];
  return { model: name('model'), key: name('key'), maxTokens: name('maxTokens') };
}

/** What to change in a step this panel once gave names it doesn't have: the values under their right names, the wrong ones gone (undefined).
 * null when there is nothing to repair. */
export function repairs(properties: Settings | undefined, attributes: Settings): Settings | null {
  if (!properties) return null;
  const right = settingNames(properties, attributes);
  const changes: Settings = {};
  for (const of of Object.keys(NAMES) as Setting[]) {
    for (const wrong of NAMES[of]) {
      if (properties[wrong] || attributes[wrong] === undefined) continue;
      changes[wrong] = undefined;
      // api_key holds "${NAME}"; the other setting wants just the name, and never a key itself.
      const value = of !== 'key' ? attributes[wrong] : right.key === 'api_key_env_var' ? /^\$\{(\w+)\}$/.exec(String(attributes[wrong]))?.[1] : `\${${attributes[wrong]}}`;
      if (attributes[right[of]] === undefined && value !== undefined && value !== '' && properties[right[of]]) changes[right[of]] = value;
    }
  }
  if (attributes.stream !== undefined && !properties.stream) changes.stream = undefined;
  return Object.keys(changes).length ? changes : null;
}
