import { useCallback, useEffect, useRef, useState } from "react";

const EMPTY = { data: null, error: null, loading: true };

// One section's read with its own loading, error and retry, so one failed read
// never blanks the other sections. Only the newest response paints. `load` always
// runs the current read, so a refresh that follows a slow action uses the
// window on screen now. A refresh keeps the rows it replaces (the list must not
// jump while someone works down it); a new `scope` starts empty. `current` is
// true only after a finished, good read: totals, "nothing here" lines and billing
// wait for it.
export function useRecoveryRead(read, scope = null) {
  const [state, setState] = useState({ scope, ...EMPTY });
  const currentRef = useRef(null);
  const sequenceRef = useRef(0);
  currentRef.current = { read, scope };

  const load = useCallback(async () => {
    const current = currentRef.current;
    const sequence = ++sequenceRef.current;
    const settle = (result) => {
      if (sequence === sequenceRef.current) setState((prev) => ({ ...prev, ...result, loading: false }));
    };
    setState((prev) => ({ ...EMPTY, scope: current.scope, data: prev.scope === current.scope ? prev.data : null }));
    try {
      settle({ data: await current.read() });
    } catch (error) {
      settle({ error });
    }
  }, []);

  useEffect(() => { void load(); }, [scope, load]);

  const shown = state.scope === scope ? state : EMPTY;
  return { ...shown, current: !shown.loading && !shown.error, load };
}
