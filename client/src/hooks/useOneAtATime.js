// admin-ui-standard: v1
import { useCallback, useRef } from 'react';

/** One action at a time. A button goes grey only at the next render, which is one tap too late: this holds back the second tap
 *  itself, which then does nothing and answers false. The actions on one record share one, so they cannot run over each other. */
export default function useOneAtATime() {
  const going = useRef(false);
  return useCallback(async (act) => {
    if (going.current) return false;
    going.current = true;
    try { return await act(); } finally { going.current = false; }
  }, []);
}
