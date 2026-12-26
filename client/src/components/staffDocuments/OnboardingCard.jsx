import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardCheck } from 'lucide-react';
import useReadAgain from '../../hooks/useReadAgain';
import { request } from './common';

// Today-page card for staff onboarding documents. It sits in the
// page flow above the route, never over content. Hidden while staff documents are unavailable,
// while the server says onboarding is off, on a failed read, and when nothing is outstanding.
export function outstandingLabel(count) {
  return count === 1 ? 'Sign 1 document to finish setup' : `Sign ${count} documents to finish setup`;
}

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

export default function OnboardingCard({ available }) {
  const outstanding = useOutstandingDocuments(available);
  if (!available || !outstanding.length) return null;
  return <section className="tf-card" data-testid="onboarding-card" aria-label="Finish setup" style={{ marginBottom: 12 }}>
    <div className="tf-card-top" style={{ fontSize: 14 }}><ClipboardCheck aria-hidden="true" />Finish setup</div>
    <div className="tf-card-main">
      <h2>{outstandingLabel(outstanding.length)}</h2>
      <p className="tf-muted">Next: {outstanding[0].title}</p>
      <div className="tf-actions"><Link className="tf-button tf-primary" to={onboardingLink(outstanding[0])}>Open</Link></div>
    </div>
  </section>;
}
