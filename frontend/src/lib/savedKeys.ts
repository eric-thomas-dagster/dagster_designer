// Picking a saved key for a step's setting: the ones that look like this service's come first.

const parts = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const COMMON = new Set(['env', 'var', 'component', 'key', 'api', 'token', 'secret', 'id', 'ingestion', 'asset', 'sink', 'source', 'resource', 'password', 'url']);

/** Whether a saved key says it is for this service: STRIPE_API_KEY isn't for HubSpot. */
export function isForService(name: string, componentType: string): boolean {
  const service = parts(componentType.split('.').pop() ?? '').filter((p) => !COMMON.has(p));
  return parts(name).some((p) => service.includes(p));
}

/** Saved key names, likeliest first: sharing the service's name counts most, then the setting's own words. */
export function rankKeys(names: string[], componentType: string, field: string): string[] {
  const service = new Set(parts(componentType.split('.').pop() ?? '').filter((p) => !COMMON.has(p)));
  const setting = new Set(parts(field).filter((p) => p !== 'env' && p !== 'var'));
  const score = (n: string) => parts(n).reduce((t, p) => t + (service.has(p) ? 10 : 0) + (setting.has(p) ? 1 : 0), 0);
  return [...names].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
}

const KIND = /(Component|Ingestion|Asset|Sink|Source|Reader|Writer|Sensor|Check|Job|Resource|Trigger|Workspace|Agent|Query|To)$/;

/** What a key for this setting is usually called, likeliest first: the name it gets when it is pasted here (`_variable` in connection_form.py), and that without "ingestion". */
export function usualNames(componentType: string, field: string): string[] {
  const full = (componentType.split('.').pop() ?? '').replace(/Component$/, '');
  let service = full;
  for (let next = service.replace(KIND, ''); next && next !== service; next = service.replace(KIND, '')) service = next;
  const prefix = (service || full).replace(/([a-z0-9])(?=[A-Z])/g, '$1_').replace(/\W+/g, '_').toUpperCase();
  const end = field.replace(/_env_var$/, '').toUpperCase();
  return [...new Set([prefix.replace(/_INGESTION$/, ''), prefix])].map((p) => (!p || end.startsWith(p) ? end : `${p}_${end}`));
}

/** "API Key Env Var" -> "API Key": the person deals with the key, Designer with the variable. */
export function keyLabel(label: string): string {
  return label.replace(/\s*\bEnv(ironment)?\s*Var(iable)?(\s+Name)?\b/i, '').trim().replace(/\b(Api|Url|Id|Uri)\b/g, (w) => w.toUpperCase()) || label;
}

/** "Environment variable holding the Adyen API key" -> "Adyen API key". */
export function keyHelp(help: string): string {
  const text = help.replace(/^(name of )?(the |an? )?env(ironment)?[ -]?var(iable)?( name)?( that)?( holding| containing| contains| holds| with| for)?( the| an?)?\s+/i, '');
  const plain = text.replace(/;?\s*read at run ?time\b/i, '').replace(/\s*(Alternative to|Mutually exclusive with) [^.]*(\.|$)/i, '').trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** A setting that holds the key itself, with a saved key to pick under it: "Use ${X} for env vars." is then done for the person. */
export function heldKeyHelp(help: string): string {
  return help.replace(/\s*\(use \$\{\w+\}[^)]*\)/gi, '').replace(/\s+with \$\{\w+\} syntax/gi, '').replace(/(^|\s)Use \$\{\w+\}[^.]*(\.|$)/gi, '').trim();
}

/** Many steps take a key two ways: typed into the step's file (`api_key`), or saved (`api_key_env_var`). Two fields
 * both called "Api Key" is a puzzle, so only the saved one is shown, unless the other is already in use. */
export function savedTwinShown(name: string, value: unknown, properties: Record<string, unknown> | undefined): boolean {
  return (value === undefined || value === null || value === '') && !!properties && `${name}_env_var` in properties;
}
