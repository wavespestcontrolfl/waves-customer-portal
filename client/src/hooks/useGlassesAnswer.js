import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { adminFetch } from '../lib/adminFetch';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NEWEST = 'newest';
const PAGE_LOADS_WITHIN_MS = 15 * 1000;

/**
 * A tap on "Your answer is ready." opens ?spoken=<that command> (server glasses-commands.js, tellPhone):
 * show it in Ask Waves, with its card. `show(taskId)`, or `show(null, words)` when there is none to open.
 * The iPhone's own notification (app 1.16, GlassesCommands.swift) knows no command: it opens ?ask=latest, the newest one.
 * The mark leaves the address first, because the box starts clean whenever the address changes.
 *
 * The box also starts clean when the page behind it has loaded and says what it shows. `epochRef` counts every clean
 * start and `pageResetsRef` those a page made; the rest he made himself (a question, New chat, another conversation).
 * After a page's, the answer is shown again; after his own it stays away.
 *
 * Returns the session a task is read with: a spoken command was saved in a session of its own, any other in this one.
 */
export default function useGlassesAnswer(sessionId, epochRef, pageResetsRef, show) {
  const location = useLocation();
  const navigate = useNavigate();
  const wanted = useRef(null);
  const tap = useRef(null); // { path, until, his, answer, resets }
  const sessionsRef = useRef({});
  const showRef = useRef(show);
  showRef.current = show;
  const his = useCallback(() => epochRef.current - pageResetsRef.current, [epochRef, pageResetsRef]);
  const give = useCallback((now) => {
    now.resets = pageResetsRef.current;
    showRef.current(...now.answer);
    now.his = his(); // opening a task is a clean start too
  }, [his, pageResetsRef]);

  useEffect(() => {
    const search = new URLSearchParams(location.search);
    const spoken = search.get('spoken');
    const newest = search.get('ask') === 'latest';
    if (UUID.test(spoken) || newest) {
      wanted.current = UUID.test(spoken) ? spoken : NEWEST;
      search.delete('spoken');
      if (newest) search.delete('ask');
      navigate({ pathname: location.pathname, search: search.toString(), hash: location.hash }, { replace: true });
      return;
    }
    const command = wanted.current;
    if (!command) return;
    wanted.current = null;
    const now = { path: location.pathname, until: Date.now() + PAGE_LOADS_WITHIN_MS, his: his() };
    tap.current = now;
    adminFetch(`/admin/glasses/last${command === NEWEST ? '' : `?command=${command}`}`)
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({}))
      .then(({ last, running }) => {
        if (tap.current !== now || now.his !== his()) return;
        if (last) sessionsRef.current[last.taskId] = last.sessionId;
        now.answer = last ? [last.taskId] : [null, running ? 'Waves is still working on it.' : 'That answer is gone. Ask again here.'];
        give(now);
      });
  }, [location.pathname, location.search, location.hash, navigate, his, give]);

  // Runs after the box's own clean start in the same turn: the box calls this hook below that effect.
  useEffect(() => {
    const now = tap.current;
    if (now?.answer && now.resets !== pageResetsRef.current && now.his === his() && now.path === location.pathname && Date.now() < now.until) give(now);
  });
  return (taskId) => sessionsRef.current[taskId] || sessionId;
}
