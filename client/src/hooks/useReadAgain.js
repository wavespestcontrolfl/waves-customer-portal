import { useCallback, useState } from 'react';
import useVisiblePageRefresh from './useVisiblePageRefresh';

// For a read that a page makes once, when it opens, and that shows nothing when it fails. Call `failed(err)` then, and list
// `round` among the effect's dependencies: a read that got no answer, or a server fault, is made again by itself, as soon as
// the signal or the person is back, and every 30 seconds while the page is on screen. A refusal is an answer.
export default function useReadAgain() {
  const [{ round, waiting }, setState] = useState({ round: 0, waiting: false });
  useVisiblePageRefresh(() => setState((now) => ({ round: now.round + 1, waiting: false })), { enabled: waiting });
  const failed = useCallback((err) => {
    if (!(err?.status < 500)) setState((now) => ({ ...now, waiting: true }));
  }, []);
  return [round, failed];
}
