import { useEffect, useRef, useState } from 'react';
import { CHANGED_NOTE } from '../lib/adminAlertRow';

// Recently done admin alerts and their Reopen, for the bell and the Alerts page Feed. `open`: the surface is showing.
export default function useRecentlyDone({ open, basePath, requestJson, loadNotifications, fetchCount }) {
  // "Recently done" (admin role only): done rows from the last 7 days, so an
  // accidental Done can be reopened. doneError is 'load' | 'reopen' | null.
  const [doneOpen, setDoneOpen] = useState(false);
  const [doneRows, setDoneRows] = useState([]);
  const [doneLoading, setDoneLoading] = useState(false);
  const [doneError, setDoneError] = useState(null);
  const [doneNext, setDoneNext] = useState(null); // the server's cursor for older done rows
  const [doneNote, setDoneNote] = useState(null); // short inline note after a stale Reopen
  // A request can finish after the user expands or hides Recently done.
  const doneVisible = useRef(false);
  useEffect(() => { doneVisible.current = open && doneOpen; }, [open, doneOpen]);
  const doneSeqRef = useRef(0);
  // more: append the page after the last one read (keyset cursor), so every
  // done row in the window is reachable however many closed after it.
  const loadDone = async ({ more = false } = {}) => {
    const seq = ++doneSeqRef.current;
    setDoneLoading(true);
    setDoneError(null);
    if (!more) {
      setDoneRows([]);
      setDoneNext(null);
    }
    try {
      const d = await requestJson(`${basePath}/done${more && doneNext ? `?before=${encodeURIComponent(doneNext)}` : ''}`);
      if (seq !== doneSeqRef.current) return;
      setDoneRows(prev => {
        if (!more) return d.notifications || [];
        const ids = new Set(prev.map(n => n.id));
        return [...prev, ...(d.notifications || []).filter(n => !ids.has(n.id))];
      });
      setDoneNext(d.next || null);
    } catch {
      if (seq !== doneSeqRef.current) return;
      setDoneError('load');
    }
    setDoneLoading(false);
  };

  const toggleDone = () => {
    const next = !doneOpen;
    setDoneOpen(next);
    setDoneNote(null);
    if (next) loadDone();
  };

  // Reopen puts the row back in the bell: it leaves this list once the server
  // accepts it, then the main list and the badge are re-read. `doneAt` is the
  // full-precision done_at token the list served for this row: the server
  // reopens only while the row is still done by that close, so a stale list
  // can never clear a NEWER completion. A 409 means the row changed (or is no
  // longer reopenable): the list is re-read and a short note says so.
  const reopenDone = async (n) => {
    setDoneError(null);
    setDoneNote(null);
    try {
      await requestJson(`${basePath}/${n.id}/reopen`, { method: 'PUT', body: JSON.stringify({ doneAt: n.done_at_token }) });
    } catch (err) {
      if (err?.status === 409) {
        loadDone();
        setDoneNote(CHANGED_NOTE);
        return;
      }
      setDoneError('reopen');
      return;
    }
    setDoneRows(prev => prev.filter(x => x.id !== n.id));
    loadNotifications();
    fetchCount();
  };

  const refreshDone = () => { if (doneVisible.current) loadDone(); };
  return {
    setDoneOpen, refreshDone,
    doneProps: { doneOpen, toggleDone, doneLoading, doneError, doneNote, doneRows, doneNext, loadDone, reopenDone },
  };
}
