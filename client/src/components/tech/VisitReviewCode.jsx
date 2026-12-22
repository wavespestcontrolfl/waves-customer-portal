import { useEffect, useState } from 'react';
import { Button, Sheet, SheetBody, SheetHeader } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import LinkCode from '../admin/LinkCode';
import { ReviewTextCompose, useReviewTextOn } from './ReviewTextPanel';

// Part of the finished-visit sheet, so it uses that sheet's own buttons (one solid button at a time).
// The review code comes up by itself when a visit is finished (owner 2026-12-21). No code from the server, or no
// answer: nothing shows, because the visit is saved either way.
// `texting` lives in the saved screen, so its own button can step back while a text is being written.
function useVisitReviewCode(visitId) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let live = true;
    setUrl('');
    if (visitId) {
      Promise.resolve().then(() => adminFetch(`/tech/visit-review-code/${encodeURIComponent(visitId)}`, { method: 'POST' }))
        .then((answer) => { if (live) setUrl(answer?.url || ''); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [visitId]);
  return url;
}

export default function VisitReviewCode({ visitId, texting, setTexting }) {
  const url = useVisitReviewCode(visitId);
  return <ReviewCode visitId={visitId} url={url} texting={texting} setTexting={setTexting} />;
}

function ReviewCode({ visitId, url, texting, setTexting }) {
  const canText = useReviewTextOn(Boolean(url));
  if (!url) return null;
  const showCode = () => setTexting(false);
  if (texting) {
    return (
      <div className="flex flex-col gap-3">
        <ReviewTextCompose visitId={visitId} onDone={showCode} />
        <Button variant="ghost" className="tech-visit-action tech-visit-wide" onClick={showCode}>Show the code</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 [&_h2]:!text-inherit [&_p]:!text-inherit">
      <LinkCode name="Scan to leave a Google review" getUrl={() => url} />
      {canText && <Button variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => setTexting(true)}>Text the link</Button>}
    </div>
  );
}

// A one-tap finish closes its sheet and sends a minute later (GATE_FAST_COMPLETE_ONE_TAP_SEND). When it is really sent,
// the technician's home screen offers the code here instead.
export function SentVisitCode({ visit, onClose }) {
  const url = useVisitReviewCode(visit?.id);
  const [open, setOpen] = useState(false);
  const [texting, setTexting] = useState(false);
  useEffect(() => { setOpen(false); }, [visit?.id]); // it always opens on the code: the customer may be looking
  if (!visit || !url) return null;
  return (
    <section className="tf-open" aria-label="Review code">
      <div className="tf-open-row tf-hold-pill" role="status">
        <button type="button" className="tf-hold-pill-main" onClick={() => { setTexting(false); setOpen(true); }}><strong>{`Show ${visit.customerName || 'the customer'} the review code`}</strong></button>
        <button type="button" className="tf-hold-pill-undo" onClick={onClose}>Dismiss</button>
      </div>
      <Sheet open={open} onClose={() => setOpen(false)} ariaLabel="Review code">
        <SheetHeader><Button variant="ghost" className="min-h-11" onClick={() => setOpen(false)}>Close</Button></SheetHeader>
        <SheetBody><ReviewCode visitId={visit.id} url={url} texting={texting} setTexting={setTexting} /></SheetBody>
      </Sheet>
    </section>
  );
}
