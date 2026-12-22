import { useCallback, useEffect, useState } from 'react';
import {
  SIMPLE_MODE_EVENT,
  getShowAdvanced,
  plainLabel,
  resolveSimpleMode,
  setShowAdvanced as storeShowAdvanced,
  setSimpleMode as storeSimpleMode,
} from '@/lib/simpleMode';

// Decided once per page load, before any component writes the keys that mark someone as an existing user.
const initialSimple = resolveSimpleMode();

/** Simple mode and its Advanced switch, kept in step across every component that reads them. */
export function useSimpleMode() {
  const [simple, setSimple] = useState<boolean>(initialSimple);
  const [showAdvanced, setAdvanced] = useState<boolean>(getShowAdvanced);
  useEffect(() => {
    const sync = () => {
      setSimple(resolveSimpleMode());
      setAdvanced(getShowAdvanced());
    };
    window.addEventListener(SIMPLE_MODE_EVENT, sync);
    return () => window.removeEventListener(SIMPLE_MODE_EVENT, sync);
  }, []);
  /** The label to show for a Dagster word: plain in Simple mode, unchanged otherwise. */
  const t = useCallback((label: string) => plainLabel(label, simple), [simple]);
  return {
    simple,
    /** True when advanced features should show: always outside Simple mode, otherwise when the switch is on. */
    advanced: !simple || showAdvanced,
    showAdvanced,
    setSimpleMode: storeSimpleMode,
    setShowAdvanced: storeShowAdvanced,
    t,
  };
}
