import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';
import { UNREAD_CHANGED_EVENT } from './useUnreadConversations';
import { isBellTextOpen } from '../lib/adminBellText';
import { CHANGED_NOTE, displayTitle, titleWithoutArea } from '../lib/adminAlertRow';
import { etDateString, formatETTime } from '../lib/timezone';

const BASE = '/admin/notifications';
const NO_ROWS = { group: 'all', rows: [], next: null, state: 'loading' };

async function send(path, method, body) {
  const response = await adminFetch(`${BASE}${path}`, method ? { method, body } : {});
  if (response.ok) return response.json();
  throw Object.assign(new Error('request failed'), { status: response.status });
}

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
// "Cleared: Dana Example, answered by email"
function clearedText(row) {
  const who = row.customer?.name || titleWithoutArea(displayTitle(row), row.metadata?.area);
  return `Cleared: ${who}${row.resolution ? `, ${lowerFirst(row.resolution)}` : ''}`;
}
const backText = (until) => `Back ${etDateString(new Date(until)) === etDateString() ? '' : 'tomorrow '}at ${formatETTime(until).replace(':00', '')}`;

/** One filter's rows and paging. `clear` empties them for a filter just picked, or before a retry. */
function useGroupRows() {
  const [filtered, setFiltered] = useState(NO_ROWS);
  const listSeq = useRef(0);
  const shown = useRef(0); // rows a filter has on screen
  useEffect(() => { shown.current = filtered.rows.length; }, [filtered]);

  const readGroup = useCallback(async (name, before = null) => {
    const seq = ++listSeq.current;
    if (before) setFiltered((was) => ({ ...was, state: 'more' }));
    try {
      // A quiet read covers every row on screen, as the bell's own list does; the next page is always 30.
      const page = await send(`?limit=${before ? 30 : Math.max(30, shown.current)}&group=${name}${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      if (seq !== listSeq.current) return;
      // A text being written on a row holds a quiet read that was already on its way: the rows stay as they are.
      if (!before && shown.current && isBellTextOpen()) { setFiltered((was) => ({ ...was, state: 'ready' })); return; }
      setFiltered((was) => {
        const kept = before ? was.rows : [];
        const ids = new Set(kept.map((n) => n.id));
        return { group: name, rows: [...kept, ...page.notifications.filter((n) => !ids.has(n.id))], next: page.next || null, state: 'ready' };
      });
    } catch {
      if (seq !== listSeq.current) return;
      // Rows already on screen stay when a quiet read fails.
      setFiltered((was) => (was.group === name && was.rows.length ? { ...was, state: before ? 'more-failed' : 'ready' } : { ...NO_ROWS, group: name, state: 'failed' }));
    }
  }, []);

  const clear = (name) => {
    listSeq.current += 1;
    shown.current = 0;
    setFiltered({ ...NO_ROWS, group: name });
  };
  return { filtered, readGroup, clear };
}

/**
 * The office bell as an inbox (owner 2026-12-24; server/services/bell-inbox.js): its filters, Later, and the last alert
 * that cleared, with Undo. `list` is the bell's own list and paging; a filter reads its own pages.
 */
export default function useBellInbox({ enabled, list }) {
  const { notifications, loadNotifications } = list;
  const [group, setGroup] = useState('all');
  const [facts, setFacts] = useState({ counts: null, cleared: null });
  const [later, setLater] = useState(null); // { id, until }: the row just put off
  const [note, setNote] = useState(null);
  const factsSeq = useRef(0);
  const { filtered, readGroup, clear } = useGroupRows();

  // The bell's list was read again, or a row left it: so were these.
  useEffect(() => {
    if (!enabled) return;
    const seq = ++factsSeq.current;
    send('/inbox').then(({ counts = null, cleared = null }) => { if (seq === factsSeq.current) setFacts({ counts, cleared }); }, () => {});
    if (group !== 'all' && !isBellTextOpen()) readGroup(group);
  }, [enabled, notifications, group, readGroup]);

  const pick = (name) => {
    if (name === group) return;
    clear(name);
    setGroup(name);
  };

  const reload = () => {
    window.dispatchEvent(new Event(UNREAD_CHANGED_EVENT));
    return loadNotifications({ silent: true });
  };

  const putLater = async (n) => {
    setNote(null);
    try {
      const { until } = await send(`/${n.id}/later`, 'PUT', { version: n.version });
      setLater({ id: n.id, until });
    } catch (err) {
      setNote(err.status === 409 ? CHANGED_NOTE : 'Couldn\u2019t put that off. Try again.');
      if (err.status !== 409) return;
    }
    await reload();
  };

  const undo = async () => {
    setNote(null);
    try {
      if (later) await send(`/${later.id}/later`, 'DELETE');
      else await send(`/${facts.cleared.id}/reopen`, 'PUT', { doneAt: facts.cleared.done_at_token });
    } catch (err) {
      setNote(err.status === 409 ? CHANGED_NOTE : 'Couldn\u2019t undo that. Try again.');
      if (err.status !== 409) return;
    }
    setLater(null);
    await reload();
  };

  const view = group === 'all' ? list : {
    notifications: filtered.rows,
    loading: filtered.state === 'loading',
    loadFailed: filtered.state === 'failed',
    hasMore: Boolean(filtered.next),
    loadingMore: filtered.state === 'more',
    moreFailed: filtered.state === 'more-failed',
    loadNotifications: () => { clear(group); return readGroup(group); },
    loadMore: () => readGroup(group, filtered.next),
  };
  const { cleared } = facts;
  const bar = later ? backText(later.until) : (cleared && clearedText(cleared));
  return { group, pick, counts: facts.counts, view, putLater, undo, bar, note, forgetLater: () => setLater(null), clearedBy: cleared?.resolution || null };
}
