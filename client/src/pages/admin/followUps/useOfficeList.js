// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../../utils/admin-fetch';

const PAGE = 200;
const once = (rows) => [...new Map(rows.map((row) => [String(row.id ?? row.callLogId), row])).values()];

/** Every page of `lists`, so no row waits behind a button: a full page may have more after it. */
export async function readPages(path, lists) {
  const readPage = (offset) => adminFetch(`${path}?limit=${PAGE}&offset=${offset}`);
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

/** One list of the page. A failed read keeps what is known, and an answer to an older question is dropped. */
export default function useOfficeList(ask) {
  const [state, setState] = useState({ data: null, failed: false });
  const latest = useRef(0);
  const read = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    const data = await ask().catch(() => null);
    if (mine === latest.current) setState((had) => ({ data: data || had.data, failed: !data }));
  }, [ask]);
  useEffect(() => {
    void read();
    return () => { latest.current += 1; };
  }, [read]);
  return { ...state, read };
}
