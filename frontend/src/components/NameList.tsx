import { useState } from 'react';
import { stepTitle } from '@/lib/stepTitle';

/** "Used by Orders, Customers and 208 more": the first few names, and the rest on request. */
export function NameList({ before, keys, show = 3 }: { before: string; keys: string[]; show?: number }) {
  const [all, setAll] = useState(false);
  const names = keys.map((k) => stepTitle(k)), more = names.length - show;
  if (more < 2 || all) {  // "and 1 more" takes the room of the name itself
    return <>{before} {names.join(', ')}{all && <> <button type="button" onClick={() => setAll(false)} className="text-primary hover:underline">Show fewer</button></>}</>;
  }
  return <>{before} {names.slice(0, show).join(', ')} and <button type="button" onClick={() => setAll(true)} className="text-primary hover:underline">{more} more</button></>;
}
