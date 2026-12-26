// admin-ui-standard: v1
// Everything on the Follow-ups tab, read by the Schedule page so the tab can say how many there are from any other tab.
import { useMemo, useState } from 'react';
import useSavedFastCompletions from '../../../hooks/useSavedFastCompletions';
import useSavedVisits from '../../../hooks/useSavedVisits';
import useVisiblePageRefresh from '../../../hooks/useVisiblePageRefresh';
import { adminFetch } from '../../../utils/admin-fetch';
import openAlerts from './openAlerts';
import openVisits from './openVisits';
import withUnsent from './unsentCloseouts';
import useOfficeList, { readPages } from './useOfficeList';

const REFRESH_MS = 120000;
const askVisits = () => readPages('/admin/command-center/stale-visits', ['visits']);
const askMoney = () => readPages('/admin/schedule/forgotten-money', ['stuckOnSite', 'droppedBookings', 'forgottenQuotes']);
const askAlerts = () => readPages('/admin/dispatch/alerts', ['alerts']);
// Holds can be switched off on the server: then there is no such list, and nothing failed.
const askHeld = () => adminFetch('/admin/schedule/on-hold').catch((error) => {
  if (error.details?.enabled === false) return { visits: [] };
  throw error;
});

function rowsOf({ visits, alerts, money, held }, attempts, savedVisits) {
  const { flagged, toBook, toCheck } = openAlerts(alerts.data || {});
  const { droppedBookings = [], forgottenQuotes = [] } = money.data || {};
  const { unbilledCompleted = [], ambiguousCharges = [] } = visits.data || {};
  return {
    ...withUnsent(openVisits(visits.data || {}, money.data || {}, flagged), attempts, savedVisits),
    toBook, toCheck, held: held.data?.visits || [], droppedBookings, forgottenQuotes, unbilledCompleted, ambiguousCharges,
  };
}

/** `enabled` for the office only: a technician may not read these lists. `open`: the tab is on screen, so everything is read again. */
export default function useFollowUps({ enabled, operatorId, open }) {
  const [reads, setReads] = useState(0);
  const version = Number(open);
  const lists = {
    visits: useOfficeList(enabled ? askVisits : null, version), alerts: useOfficeList(enabled ? askAlerts : null, version),
    money: useOfficeList(enabled ? askMoney : null, version), held: useOfficeList(enabled ? askHeld : null, version),
  };
  const saved = useSavedFastCompletions({ operatorId: enabled ? operatorId : '', schedule: reads, openSheets: [open] });
  // A new array each read, so a visit that could not be read is asked for again.
  const none = useMemo(() => [], [reads, open]);
  const savedVisits = useSavedVisits([...saved.attempts.keys()], none);
  const refresh = () => {
    setReads((n) => n + 1);
    return Promise.all(Object.values(lists).map((list) => list.read()));
  };
  useVisiblePageRefresh(refresh, { intervalMs: REFRESH_MS, enabled });
  const rows = rowsOf(lists, saved.attempts, savedVisits);
  const settled = !saved.checkPending && Object.values(lists).every((list) => list.data || list.failed);
  const count = settled ? Object.values(rows).reduce((sum, list) => sum + list.length, 0) : 0;
  return { lists, rows, settled, count, refresh };
}
