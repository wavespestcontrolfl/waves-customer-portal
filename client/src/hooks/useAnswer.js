// What the server answers at `path`. No path: nothing is asked. A failed read is asked again when the connection is back.
import { useCallback, useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

export default function useAnswer(path) {
  const [turn, setTurn] = useState(0);
  const [state, setState] = useState({});
  const retry = useCallback(() => setTurn((n) => n + 1), []);
  const question = path && `${turn} ${path}`;
  useEffect(() => {
    if (!path) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    adminFetch(path, { signal })
      .then((res) => { if (!res.ok) throw new Error(); return res.json(); })
      .then((data) => { if (!signal.aborted) setState({ question, data }); })
      .catch(() => { if (!signal.aborted) setState({ question, error: true }); });
    return () => controller.abort();
  }, [path, question]);
  const { data, error } = state.question === question ? state : {};
  useEffect(() => {
    if (!error) return undefined;
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [error, retry]);
  return { data, error, retry };
}
