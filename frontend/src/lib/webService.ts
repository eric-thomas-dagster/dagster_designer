import type { WebServiceAction } from '@/services/api';

/** What to tick at first: everything that only looks, unless that is too much to choose well from. */
export const atFirst = (can: WebServiceAction[]) => {
  const looks = can.filter((a) => a.looks && !a.old);
  return looks.length <= 12 ? looks.map((a) => a.id) : [];
};

/** "Swagger Petstore - OpenAPI 3.0" -> "swagger_petstore" */
export function nameFor(title: string) {
  const plain = title.toLowerCase().replace(/\b(open\s?api|rest|api|v?\d+(\.\d+)*)\b/g, ' ');
  const name = plain.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40).replace(/_+$/, '');
  return !name ? 'web_service' : /^\d/.test(name) ? `_${name}` : name;
}
