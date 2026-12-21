import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { adminFetch, adminLoginUrl, PREVIEW_SIGN_IN_CODES } from '../utils/admin-fetch';

// What the admin assessment detail answers when there is nothing to preview:
// unknown type, not an admin, unknown assessment.
const REFUSAL_STATUSES = new Set([400, 403, 404]);
const IDLE = { report: null, loading: false, loadError: false, refusal: null };

async function loadPublic(url) {
  const res = await fetch(url);
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`report fetch failed: ${res.status}`);
  const body = await res.json();
  return body.report || null;
}

// Staff preview of a photo report page: ?adminPreview=1, the estimate page's
// convention. The page's path then carries the assessment id, not a report token.
export function useStaffPreview() {
  return useSearchParams()[0].get('adminPreview') === '1';
}

/**
 * Loads a photo report (lawn or pest) for its customer page.
 *   publicUrl:   the customer's tokenized endpoint.
 *   previewPath: the admin assessment detail. A staff preview reads it with the
 *                staff sign-in instead, and never calls the token endpoint.
 * Returns { report, loading, loadError, refusal, preview, reload }. A missing or
 * expired link is a null report; `refusal` is the server's reason a preview
 * cannot be shown. A reply that lands after the inputs changed is dropped.
 */
export default function usePhotoReport(publicUrl, previewPath) {
  const preview = useStaffPreview();
  const seqRef = useRef(0);
  const [state, setState] = useState({ ...IDLE, loading: true });

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    // A token change reuses the mounted page: the last report must not linger.
    setState({ ...IDLE, loading: true });
    let next;
    try {
      const report = preview
        ? (await adminFetch(previewPath, { redirectOn401: false })).customer_preview || null
        : await loadPublic(publicUrl);
      next = { ...IDLE, report };
    } catch (err) {
      // A signed-out or half-signed-in staff member goes to the sign-in and comes back here.
      if (preview && (err.status === 401 || PREVIEW_SIGN_IN_CODES.has(err.code))) {
        window.location.assign(adminLoginUrl(window.location));
        return;
      }
      const refused = preview && REFUSAL_STATUSES.has(err.status);
      next = { ...IDLE, loadError: !refused, refusal: refused ? err.message : null };
    }
    if (seq === seqRef.current) setState(next);
  }, [preview, publicUrl, previewPath]);

  useEffect(() => {
    reload();
    return () => { seqRef.current += 1; };
  }, [reload]);

  return { ...state, preview, reload };
}
