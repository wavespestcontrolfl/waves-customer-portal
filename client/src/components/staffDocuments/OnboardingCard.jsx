// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import useReadAgain from '../../hooks/useReadAgain';
import { request } from './common';

// The first outstanding document, opened in Staff > Team > Documents. A form or procedure starts the member's
// own record there; nothing is pre-created.
export const onboardingLink = (item) => `/admin/timetracking?${new URLSearchParams({ tab: 'documents', document: item.document_id, version: item.version_id })}`;

// What is left to sign: none while staff documents are unavailable, the server says onboarding is off, or the read failed.
export function useOutstandingDocuments(available) {
  const [outstanding, setOutstanding] = useState([]);
  const [round, failed] = useReadAgain();
  useEffect(() => {
    setOutstanding([]);
    if (!available) return undefined;
    const controller = new AbortController();
    Promise.resolve(request('/onboarding', undefined, controller.signal))
      .then(result => { if (!controller.signal.aborted && result?.enabled === true) setOutstanding(result.documents || []); })
      .catch((err) => { if (!controller.signal.aborted) failed(err); });
    return () => controller.abort();
  }, [available, round, failed]);
  return outstanding;
}
