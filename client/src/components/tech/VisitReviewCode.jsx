// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { Button } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import LinkCode from '../admin/LinkCode';
import { ReviewTextCompose, useReviewTextOn } from './ReviewTextPanel';

// The review code comes up by itself when a visit is finished (owner 2026-12-21). No code from the server, or no
// answer: nothing shows, because the visit is saved either way.
export default function VisitReviewCode({ visitId }) {
  const [url, setUrl] = useState('');
  const [texting, setTexting] = useState(false);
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
  if (texting) return <ReviewTextCompose visitId={visitId} onShowCode={showCode} onDone={showCode} />;
  return (
    <div className="flex flex-col gap-3">
      <LinkCode name="Scan to leave a Google review" getUrl={() => url} />
      {canText && <Button variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => setTexting(true)}>Text the link</Button>}
    </div>
  );
}
