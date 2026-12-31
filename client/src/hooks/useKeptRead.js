import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { keepLastList, readLastList, startLastList } from '../lib/adminReadCache';
import useReadAgain from './useReadAgain';

const NOTHING = { key: null, value: undefined, known: false, fresh: false, answered: false, error: null };

// A read whose rows stay on screen while it is made again, so nothing under them moves (owner 2026-12-28). `key` names what is
// read: another key never shows this one's rows. On a phone the last copy of a key shows at once, and with `anyWidth`
// on a computer too.
//   known    - the server has answered for this key since the screen opened. Until then lock the rows (HoldUntilFresh).
//   fresh    - and no newer read is under way.
//   error    - why the newest read failed. The rows stay.
//   answered - nothing more to wait for before the screen is drawn: known, a last copy, a failed read, or no read at all.
// `again`: change it to read again. A failed read is made again by itself (useReadAgain); a refusal clears the rows.
export default function useKeptRead(key, read, { enabled = true, again = 0, anyWidth = false } = {}) {
  const [state, setState] = useState(NOTHING);
  const [asked, setAsked] = useState(0);
  const [round, failed] = useReadAgain();
  const last = useMemo(() => (enabled ? readLastList(key, { anyWidth }) ?? undefined : undefined), [enabled, key, anyWidth]);
  const waiters = useRef([]);
  const readRef = useRef(read);
  readRef.current = read;

  useEffect(() => {
    const done = () => waiters.current.splice(0).forEach((resolve) => resolve());
    // Nobody is left waiting on a read that is switched off.
    if (!enabled) { setState(NOTHING); done(); return undefined; }
    let live = true;
    setState((now) => (now.key === key ? { ...now, fresh: false } : { ...NOTHING, key, value: last }));
    const keep = startLastList(key, { anyWidth });
    readRef.current().then((value) => {
      if (!live) return;
      keep(value);
      setState({ key, value, known: true, fresh: true, answered: true, error: null });
      done();
    }, (err) => {
      if (!live) return;
      failed(err);
      setState((now) => (err?.status < 500 ? { ...NOTHING, key, answered: true, error: err } : { ...now, answered: true, error: err }));
      done();
    });
    return () => { live = false; };
  }, [enabled, key, again, asked, round, failed, last, anyWidth]);

  // A row the person just settled leaves at once.
  const change = useCallback((next) => setState((now) => {
    if (now.value === undefined) return now;
    const value = next(now.value);
    keepLastList(now.key, value, { anyWidth });
    return { ...now, value };
  }), [anyWidth]);
  // Resolves when that read has answered or failed.
  const reread = useCallback(() => new Promise((resolve) => { waiters.current.push(resolve); setAsked((n) => n + 1); }), []);
  // The first draw for a new key comes before its effect.
  const { value, known, fresh, answered, error } = enabled && state.key === key ? state : { ...NOTHING, value: last };
  return { value, known, fresh, error, answered: answered || !enabled || value !== undefined, change, reread };
}
