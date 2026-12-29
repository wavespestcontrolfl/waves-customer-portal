import { useCallback, useState } from 'react';
import { readLastList, startLastList } from '../lib/adminReadCache';

const ANY_WIDTH = { anyWidth: true };
const NOTHING = { key: null, rows: [], total: 0, held: false };
const lastCopy = (key) => {
  const last = readLastList(key, ANY_WIDTH);
  return last && { ...last, held: true };
};

// The rows of a list that a page reads itself. `key` names the read. One made before shows its last copy at once, `held`:
// lock those rows (HoldUntilFresh) and open none of them until the server answers.
//   open(key)              - another list is being read: its last copy, or the rows on screen until it answers.
//   read(key)              - call as the read starts; returns show(rows, total) for the server's answer, kept for the next time.
//   add(rows, total)       - the next page, under the rows on screen.
//   clear(key)             - the read failed.
export default function useLastCopy(key) {
  const [list, setList] = useState(() => lastCopy(key) || NOTHING);
  const open = useCallback((next) => setList((now) => (now.key === next ? now : lastCopy(next) || now)), []);
  const read = useCallback((next) => {
    const keep = startLastList(next, ANY_WIDTH);
    return (rows, total) => {
      const fresh = { key: next, rows, total, held: false };
      keep(fresh);
      setList(fresh);
    };
  }, []);
  const add = useCallback((rows, total) => setList((now) => {
    const shown = new Set(now.rows.map((row) => String(row.id)));
    return { ...now, rows: [...now.rows, ...rows.filter((row) => !shown.has(String(row.id)))], total };
  }), []);
  const clear = useCallback((next) => setList({ ...NOTHING, key: next }), []);
  return { list, open, read, add, clear };
}
