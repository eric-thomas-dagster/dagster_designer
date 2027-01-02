/** A form for a step that isn't from the library: a field for each setting it has now. */
export function formFor(attributes: Record<string, unknown>): { type: 'object'; properties: Record<string, { type: string; title: string; items?: { type: string } }> } {
  const typeOf = (v: unknown) => (Array.isArray(v) ? 'array' : v !== null && typeof v === 'object' ? 'object' : typeof v === 'boolean' ? 'boolean' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : 'string');
  return {
    type: 'object',
    properties: Object.fromEntries(Object.entries(attributes).map(([name, v]) => {
      const title = name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' ');
      return [name, Array.isArray(v) ? { type: 'array', title, items: { type: typeOf(v[0] ?? '') } } : { type: typeOf(v), title }];
    })),
  };
}
