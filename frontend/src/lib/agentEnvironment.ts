/** What an agent that runs on a computer gets to work with there: keys, websites, commands, and what is run before it starts. */
type Settings = Record<string, any>;

/** The first version of the component library that has these. */
export const ENVIRONMENT_SINCE = '0.10.315';

const GIT = 'Bash(git *)'; // chosen with the files
const isCommand = (rule: string) => /^Bash(\(|$)/.test(rule) && rule !== GIT;
const rulesOf = (s: Settings): string[] => (Array.isArray(s.allowed_tools) ? s.allowed_tools : ['WebSearch', 'WebFetch']);

/** The commands Claude may run: any, or the ones that match, such as "uv *". */
export function commandsOf(s: Settings): 'any' | string[] {
  const rules = rulesOf(s);
  return rules.includes('Bash') ? 'any' : rules.filter(isCommand).map((r) => r.slice(5, -1));
}
export const withCommands = (s: Settings, commands: 'any' | string[]): Settings =>
  ({ allowed_tools: [...rulesOf(s).filter((r) => !isCommand(r)), ...(commands === 'any' ? ['Bash'] : commands.map((c) => `Bash(${c})`))] });
export const runsCommands = (s: Settings) => rulesOf(s).some((r) => /^Bash(\(|$)/.test(r));

/** Lines or a comma-separated list, without empty ones or doubles. */
export const listed = (typed: string) => [...new Set(typed.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean))];
/** example.com, also from an address. */
export const siteName = (typed: string) => typed.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '');

/** Where Python and Node packages, and what installs them, come from. */
export const PACKAGE_SITES = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org', 'astral.sh', 'github.com', '*.githubusercontent.com'];

/** Settings an older library would refuse. */
export const needsEnvironment = (s: Settings) => s.env_vars !== undefined || s.allowed_domains !== undefined || !!s.setup_command;

/** The whole section in one line, for when it is closed. */
export function inShort(s: Settings, claude: boolean): string {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const commands = commandsOf(s);
  return [
    s.env_vars === undefined ? 'All keys' : s.env_vars.length ? count(s.env_vars.length, 'key') : 'No keys',
    ...(claude ? [s.allowed_domains === undefined ? 'any website' : s.allowed_domains.length ? count(s.allowed_domains.length, 'website') : 'no websites',
      commands === 'any' ? 'any command' : commands.length ? count(commands.length, 'kind') + ' of command' : 'no commands'] : []),
    ...(s.setup_command ? ['a setup step'] : []),
    count(Math.round((s.timeout_seconds ?? 1800) / 60), 'minute'),
  ].join(' · ');
}

/** What is wrong with it, or null. */
export function environmentProblem(s: Settings, name: string): string | null {
  const wrong = (s.allowed_domains ?? []).find((d: string) => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(d));
  return wrong ? `"${wrong}" isn’t a website "${name}" can be kept to. Write it like example.com or *.example.com.` : null;
}

/** On a Mac it is called python3, in most instructions just python. Claude finds out which one is there. */
export const PYTHON = ['python *', 'python3 *'];

const KEY = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|KEY|SECRET|PASSWORD)\b/g;
const TOOLS: [string, RegExp][] = [
  ['uv', /\buv (run|sync|add|pip|venv|tool|build)\b/], ['uvx', /\buvx (--from|[a-z])/], ['dg', /\bdg (check|list|launch|api|utils|dev|scaffold|plus)\b/],
  ['dagster-cloud', /\bdagster-cloud (serverless|workspace|deployment|ci|[a-z-]+ )/], ['python', /\bpython3? [\w./-]+\.py\b/], ['npm', /\bnpm (install|run|ci|test)\b/], ['npx', /\bnpx [@a-z]/],
  ['pnpm', /\bpnpm (install|run|add|test)\b/], ['dbt', /\bdbt (run|build|parse|test|compile)\b/], ['gh', /\bgh (repo|pr|api|issue|run|release)\b/], ['docker', /\bdocker (build|run|compose|push)\b/],
];
/** The keys and commands a task names in its own words. Its websites and the values of its keys stay behind in Claude. */
export function environmentIn(prompt: string): { keys: string[]; commands: string[] } {
  const scripts = [...prompt.matchAll(/(?:^|[\s`(])\.\/([\w./-]*?)[\w-]+\.(?:sh|py)\b/gm)].map((m) => `./${m[1]}*`);
  return { keys: [...new Set(prompt.match(KEY) ?? [])], commands: [...new Set([...scripts, ...TOOLS.filter(([, found]) => found.test(prompt)).flatMap(([tool]) => (tool === 'python' ? PYTHON : [`${tool} *`]))])] };
}
