import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

// Nothing about this report has reached the customer or their bill yet.
function isUnsentDraft(project) {
  return project.status === 'draft' && !project.sent_at && !project.sent_outside_portal_at
    && !project.report_hold_status && !['sending', 'sent'].includes(project.delivery_status);
}

/**
 * Loads a saved report into the form it was written on. `onDraft(project)` fills the form; `onSent(project)`
 * gets one that went out since the visit list loaded. Returns { status, photos, retry }.
 */
export default function useSavedReport(projectId, { onDraft, onSent }) {
  const [saved, setSaved] = useState({ status: projectId ? 'loading' : 'ready', photos: 0 });
  const handlers = useRef();
  handlers.current = { onDraft, onSent };
  // Counts the loads: an answer to an older one, or one that lands after the form closed, does nothing.
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!projectId) return;
    latest.current += 1;
    const mine = latest.current;
    setSaved({ status: 'loading', photos: 0 });
    try {
      const response = await adminFetch(`/admin/projects/${projectId}`);
      const { project, photos } = await response.json();
      if (mine !== latest.current) return;
      if (!response.ok || !project) throw new Error('not loaded');
      if (!isUnsentDraft(project)) { handlers.current.onSent(project); return; }
      handlers.current.onDraft(project);
      setSaved({ status: 'ready', photos: photos?.length || 0 });
    } catch {
      if (mine !== latest.current) return;
      setSaved({ status: 'failed', photos: 0 });
    }
  }, [projectId]);
  useEffect(() => {
    load();
    return () => { latest.current += 1; };
  }, [load]);
  return { ...saved, retry: load };
}
