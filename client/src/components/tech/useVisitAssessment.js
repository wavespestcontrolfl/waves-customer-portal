// client/src/components/tech/useVisitAssessment.js
//
// Build assessment: before Complete while the visit is on site, so the estimate
// can carry it while Treat today is still open (owner 2026-12-22), and on the
// saved view as Send assessment. The server answers this visit's photos only
// while the switch is on, only for an assessment visit and, to a technician, only
// for their own. Anything else, a failed read included, shows no
// section: it is an extra and never holds the sheet.
//
// Held above both views, so a run started before Complete is still the same run
// after it. `built` is what the visit already has, the server's list first: a
// sheet opened again offers the review, not a second paid build.
import { useCallback, useRef, useState } from 'react';

export default function useVisitAssessment(serviceId, request) {
  const [offer, setOffer] = useState(null);
  const [run, setRun] = useState({ state: 'idle' });
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await request(`/admin/photo-assessments/visit/${encodeURIComponent(serviceId)}/photos`);
      if (mine !== latest.current || data?.enabled !== true || !Array.isArray(data.photos)) return;
      setOffer((prev) => ({ photos: data.photos, max: data.max_photos, onSite: data.on_site === true, built: mergeBuilt(data.built, prev?.built) }));
    } catch { /* the last answer stands */ }
  }, [serviceId, request]);
  const build = async (kind, photoIds, note) => {
    setRun({ state: 'building' });
    try {
      const created = await request(`/admin/photo-assessments/${kind}`, {
        method: 'POST',
        body: JSON.stringify({ visit_photos: { scheduled_service_id: serviceId, photo_ids: photoIds }, ...(note ? { note } : {}) }),
      });
      setOffer((prev) => ({ ...prev, built: mergeBuilt([{ type: created.type, id: created.id }], prev.built) }));
      setRun({ state: 'idle' });
    } catch (err) {
      setRun({ state: 'failed', error: buildFailureText(err) });
    }
  };
  return { offer, run, load, build };
}

function mergeBuilt(first, rest) {
  const all = [...(Array.isArray(first) ? first : []), ...(rest || [])];
  return all.filter((each, index) => all.findIndex((other) => other.id === each.id) === index);
}

// A refusal built nothing and says why in the server's own words: a 4xx, or
// the server's own 503 with its reason (a photo it could not read, an analysis
// that failed). Anything else may still have built the assessment, because the
// analysis outlasts a dropped connection and an edge timeout on a long run, and
// a server error can land after the row is written. Building again would run,
// and pay for, a second one, so the sheet says to look first.
function buildFailureText(err) {
  const refused = err?.status >= 400 && err.status < 500;
  if (refused || (err?.status === 503 && err.details?.error)) return err.message;
  return 'Could not confirm the build. The assessment may still have been built: check Assessments before building again.';
}
