import type { ReactNode } from 'react';

/** The top of every page: what it is, one line about it, and what you can do on the right. */
export function PageHeader({ title, about, children, className = 'px-8 pb-4 pt-6' }: {
  title: string;
  about?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`flex flex-shrink-0 flex-wrap items-start justify-between gap-x-6 gap-y-3 ${className}`}>
      <div className="min-w-0 max-w-3xl">
        <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
        {about && <p className="mt-1 text-sm text-gray-500">{about}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}
