import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { adminFetch } from '../lib/adminFetch';

/**
 * A tap on "Your answer is ready." opens ?ask=latest (server glasses-commands.js, tellPhone): show the
 * newest spoken command in Ask Waves, with its card. `show({ taskId, sessionId })`, or `show(null, running)`: a spoken command was saved in a
 * session of its own, so it is read with that one. The mark leaves the address first, because the box starts clean
 * whenever the address changes.
 */
export default function useGlassesAnswer(show) {
  const location = useLocation();
  const navigate = useNavigate();
  const wanted = useRef(false);
  const showRef = useRef(show);
  showRef.current = show;
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    if (search.get('ask') === 'latest') {
      wanted.current = true;
      search.delete('ask');
      navigate({ pathname: location.pathname, search: search.toString(), hash: location.hash }, { replace: true });
      return;
    }
    if (!wanted.current) return;
    wanted.current = false;
    adminFetch('/admin/glasses/last')
      .then((response) => (response.ok ? response.json() : {}))
      .then(({ last, running }) => showRef.current(last || null, running === true))
      .catch(() => showRef.current(null));
  }, [location.pathname, location.search, location.hash, navigate]);
}
