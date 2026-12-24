import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { adminFetch } from '../lib/adminFetch';

/**
 * A tap on "Your answer is ready." opens ?ask=latest (server glasses-commands.js, tellPhone): show the
 * newest spoken command in Ask Waves, with its card. `show(taskId)`, or `show(null, words)` when there is none to open.
 * The mark leaves the address first, because the box starts clean whenever the address changes. `epochRef` counts the
 * conversations in the box: when he asked something newer meanwhile, the older answer stays away.
 *
 * Returns the session a task is read with: a spoken command was saved in a session of its own, any other in this one.
 */
export default function useGlassesAnswer(sessionId, epochRef, show) {
  const location = useLocation();
  const navigate = useNavigate();
  const wanted = useRef(false);
  const sessionsRef = useRef({});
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
    const epoch = epochRef.current;
    adminFetch('/admin/glasses/last')
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({}))
      .then(({ last, running }) => {
        if (epochRef.current !== epoch) return;
        if (!last) { showRef.current(null, running ? 'Waves is still working on it.' : 'That answer is gone. Ask again here.'); return; }
        sessionsRef.current[last.taskId] = last.sessionId;
        showRef.current(last.taskId);
      });
  }, [location.pathname, location.search, location.hash, navigate, epochRef]);
  return (taskId) => sessionsRef.current[taskId] || sessionId;
}
