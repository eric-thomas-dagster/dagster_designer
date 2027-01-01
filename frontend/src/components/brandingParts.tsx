import type { ReactNode } from 'react';

export const input = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm';
export const button = 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';
export const primary = 'inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50';

/** What the server said went wrong. A `code` means there is something to choose. */
export const said = (e: any): { message: string; code?: string } => {
  const d = e?.response?.data?.detail;
  return typeof d === 'object' && d?.message ? d : { message: typeof d === 'string' ? d : e?.message || 'That did not work. Try again.' };
};

export const Section = ({ title, about, children }: { title: string; about?: string; children: ReactNode }) => (
  <section aria-label={title} className="rounded-lg border border-gray-200 bg-white p-5">
    <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
    {about && <p className="mt-0.5 text-xs text-gray-500">{about}</p>}
    <div className="mt-4">{children}</div>
  </section>
);
