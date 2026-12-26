// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../../utils/admin-fetch';

const PAGE = 200;
const once = (rows) => [...new Map(rows.map((row) => [String(row.id ?? row.callLogId), row])).values()];

/** Every page of `lists`, so no row waits behind a button: a full page may have more after it. */
export async function readPages(path, lists) {
  const readPage = (offset) => adminFetch(`${path}${path.includes('?') ? '&' : '?'}limit=${PAGE}&offset=${offset}`);
  const all = await readPage(0);
  let page = all;
  for (let offset = PAGE; lists.some((key) => page[key]?.length === PAGE); offset += PAGE) {
    page = await readPage(offset);
    for (const key of lists) all[key] = once([...(all[key] || []), ...(page[key] || [])]);
    // The rows of that page lack their invoices.
    all.invoiceStatusUnavailable ||= page.invoiceStatusUnavailable;
  }
  return all;
}

/** One list of the page, read again when `version` changes. With no question it reads nothing. A failed read keeps what is known. A new question drops what the one before
 *  it answered, also when that answer is still on its way. `read` asks the question of now, also for a caller who got it earlier. */
export default function useOfficeList(question, version = 0) {
  const [state, setState] = useState({}); // { ask, data, failed }
  const latest = useRef(0);
  const asked = useRef(question);
  const read = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    const ask = asked.current;
    if (!ask) return;
    const data = await ask().catch(() => null);
    if (mine === latest.current) setState((had) => ({ ask, data: data || (had.ask === ask ? had.data : null), failed: !data }));
  }, []);
  useEffect(() => {
    asked.current = question;
    void read();
    return () => { latest.current += 1; };
  }, [question, read, version]);
  const { data = null, failed = false } = state.ask === question ? state : {};
  return { data, failed, read };
}
