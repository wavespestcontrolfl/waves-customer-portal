import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useKeepLastList } from "../../../hooks/usePhoneListReturn";
import { readLastList } from "../../../lib/adminReadCache";
import { adminFetch } from "./emailApi";

const ANY_WIDTH = { anyWidth: true };

// Keep independent request ordering and expose failure separately from data.
// `keep`: the last answer shows when the page opens again. Lock what acts on it while `state.held`: the server has not
// answered for this path yet, or is being asked again. Another path keeps the answer on screen until its own is in.
export default function useEmailResource(path, initialValue = null, { keep = false } = {}) {
  const last = useMemo(() => (keep ? readLastList(path, ANY_WIDTH) : null), [keep, path]);
  const [answer, setAnswer] = useState({ path: null, value: initialValue });
  const [state, setState] = useState({ loading: false, error: false });
  const sequence = useRef(0);
  useEffect(() => () => { sequence.current += 1; }, [path]);
  const reload = useCallback(async () => {
    const request = ++sequence.current;
    setState({ loading: true, error: false });
    try {
      const response = await adminFetch(path);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (data?.error) throw new Error("Resource unavailable");
      if (request === sequence.current) {
        setAnswer({ path, value: data });
        setState({ loading: false, error: false });
      }
    } catch {
      if (request === sequence.current) setState({ loading: false, error: true });
    }
  }, [path]);
  const known = answer.path === path;
  const value = known || last === null ? answer.value : last;
  const setValue = useCallback((next) => setAnswer((now) => {
    const shown = now.path === path || last === null ? now.value : last;
    return { path, value: typeof next === "function" ? next(shown) : next };
  }), [path, last]);
  useKeepLastList(path, value, keep && known, ANY_WIDTH);
  return [value, reload, setValue, { ...state, held: state.loading || !known, empty: answer.path === null && last === null }];
}
