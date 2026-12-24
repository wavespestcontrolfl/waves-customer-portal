import { useEffect, useState } from 'react';
import { Button, Sheet, SheetBody, SheetHeader } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import LinkCode from '../admin/LinkCode';
import { usePaidByTap } from '../../lib/tap-paid-visits';
import { ReviewTextCompose, useReviewTextOn } from './ReviewTextPanel';

// Part of the finished-visit sheet, so it uses that sheet's own buttons (one solid button at a time).
// The review code comes up by itself once a finished visit is paid by Tap to Pay (owner 2026-12-23). No code from the server, or no
// answer: nothing shows, because the visit is saved either way.
// `texting` lives in the saved screen, so its own button can step back while a text is being written.
function useVisitReviewCode(visitId) {
  const [code, setCode] = useState({ visitId: null, url: '' });
  useEffect(() => {
    let live = true;
    if (visitId) {
      Promise.resolve().then(() => adminFetch(`/tech/visit-review-code/${encodeURIComponent(visitId)}`, { method: 'POST' }))
        .then((answer) => { if (live) setCode({ visitId, url: answer?.url || '' }); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [visitId]);
  return code.visitId === visitId ? code.url : ''; // the code belongs to its visit, from the first render after a change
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
      <LinkCode name="Scan to leave a Google review" getUrl={() => url} branded />
      {canText && <Button variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => setTexting(true)}>Text the link</Button>}
    </div>
  );
}

// Payment taken after the finish, on the day's own screen: the code opens by itself, for the customer who just tapped.
export function TapPaidReviewCode({ visit, onClose }) {
  const paidByTap = usePaidByTap(visit?.id);
  const url = useVisitReviewCode(paidByTap ? visit?.id : null);
  const [texting, setTexting] = useState(false);
  useEffect(() => { setTexting(false); }, [visit?.id]); // it always opens on the code
  if (!url) return null;
  return (
    <Sheet open onClose={onClose} ariaLabel="Review code">
      <SheetHeader><Button variant="ghost" className="min-h-11" onClick={onClose}>Close</Button></SheetHeader>
      <SheetBody><ReviewCode visitId={visit.id} url={url} texting={texting} setTexting={setTexting} /></SheetBody>
    </Sheet>
  );
}
