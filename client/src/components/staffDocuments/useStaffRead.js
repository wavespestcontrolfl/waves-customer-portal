// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { request } from './common';

/** One answer of the staff document API, asked again when `reload` changes. An empty `path` asks nothing. The last answer stays
 *  until the next one is here or has failed, and `current` says that it belongs to this path. */
export default function useStaffRead(path, reload = 0, wait = 0) {
  const [answer, setAnswer] = useState({});
  const [failure, setFailure] = useState({});
  const [again, setAgain] = useState(0);
  const retry = useCallback(() => { setFailure({}); setAgain((n) => n + 1); }, []);
  useEffect(() => {
    if (!path) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const data = await request(path, undefined, signal);
        if (signal.aborted) return;
        setAnswer({ path, data });
        setFailure({});
      } catch (error) {
        if (!signal.aborted) setFailure({ path, error: error.message });
      }
    }, wait);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, reload, again, wait]);
  const current = Boolean(path) && answer.path === path;
  const failed = failure.path === path;
  return { data: failed && !current ? undefined : answer.data, current, error: failed ? failure.error : undefined, retry };
}
