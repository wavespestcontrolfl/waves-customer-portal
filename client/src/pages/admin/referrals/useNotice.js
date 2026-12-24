// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";

// The page's one line above the tab: { text, error }. flash(text) shows a result for about six seconds;
// flash(text, true) shows a problem, which stays until the next line or another tab; flash(null) clears it.
// A newer line restarts the count and the timer stops with the page.
export function useNotice() {
  const [notice, setNotice] = useState(null);
  const timer = useRef(null);
  const flash = useCallback((text, error = false) => {
    clearTimeout(timer.current);
    setNotice(text ? { text, error } : null);
    if (text && !error) timer.current = setTimeout(() => setNotice(null), 6000);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [notice, flash];
}
