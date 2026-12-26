import { useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';
import useReadAgain from './useReadAgain';

// Read the deployment gate once at the Staff/Tech page boundary.
// Returns null while loading (when authenticated), true when enabled, false when off or failed. No answer is asked again.
export default function useStaffDocumentsAvailable(authenticated = true) {
  const [available, setAvailable] = useState(authenticated ? null : false);
  const [round, failed] = useReadAgain();
  useEffect(() => {
    if (!authenticated) {
      setAvailable(false);
      return undefined;
    }
    if (!round) setAvailable(null);
    const controller = new AbortController();
    adminFetch('/tech/staff-documents/availability', { signal: controller.signal })
      .then(async response => {
        const payload = response.ok ? await response.json() : null;
        if (controller.signal.aborted) return;
        setAvailable(payload?.available === true);
        if (!response.ok) failed(response);
      }).catch((err) => { if (!controller.signal.aborted) { setAvailable(false); failed(err); } });
    return () => controller.abort();
  }, [authenticated, round, failed]);
  return authenticated ? available : false;
}
