import { useEffect, useState } from 'react';
import { Button } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import LinkCode from '../admin/LinkCode';
import { ReviewTextCompose, useReviewTextOn } from './ReviewTextPanel';

// Part of the finished-visit sheet, so it uses that sheet's own buttons (one solid button at a time).
// The review code comes up by itself when a visit is finished (owner 2026-12-21). No code from the server, or no
// answer: nothing shows, because the visit is saved either way.
// `texting` lives in the saved screen, so its own button can step back while a text is being written.
export default function VisitReviewCode({ visitId, texting, setTexting }) {
  const [url, setUrl] = useState('');
  const canText = useReviewTextOn(Boolean(url));

  useEffect(() => {
    let live = true;
    if (visitId) {
      Promise.resolve().then(() => adminFetch(`/tech/visit-review-code/${encodeURIComponent(visitId)}`, { method: 'POST' }))
        .then((answer) => { if (live) setUrl(answer?.url || ''); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [visitId]);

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
