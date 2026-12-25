// The server's answer, and until it comes the last one this device got, because a tank is mixed without signal too. `pick` takes the
// part to keep. A failed read is asked again when the connection is back.
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

function read(key) {
  try { return JSON.parse(window.localStorage.getItem(key)); } catch { return null; }
}

function save(key, data) {
  try { window.localStorage.setItem(key, JSON.stringify(data)); } catch { /* storage is full or off: nothing is kept */ }
}

export default function useSavedAnswer(path, key, pick) {
  const [turn, setTurn] = useState(0);
  const [state, setState] = useState(() => ({ data: read(key) }));
  const pickRef = useRef(pick);
  const retry = useCallback(() => setTurn((n) => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    adminFetch(path, { signal })
      .then((res) => { if (!res.ok) throw new Error(); return res.json(); })
      .then((answer) => {
        if (signal.aborted) return;
        const data = pickRef.current(answer);
        save(key, data);
        setState({ data });
      })
      .catch(() => { if (!signal.aborted) setState((had) => ({ ...had, error: true })); });
    return () => controller.abort();
  }, [path, key, turn]);
  useEffect(() => {
    if (!state.error) return undefined;
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [state.error, retry]);
  return { ...state, retry };
}
