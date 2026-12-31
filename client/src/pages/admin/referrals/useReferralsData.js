// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { readLastList, startLastList } from "../../../lib/adminReadCache";

const FAILED = Symbol("failed");
const ANY_WIDTH = { anyWidth: true };
const NOTHING = { stats: null, promoters: [], promotersMore: false, queue: [], payouts: [], inbound: { items: [] }, errors: {} };

// Every read of the Referrals page except Settings and the charts. The page opens on its last answer; `known` is false
// until the server has answered, and nothing in a list may be tapped before that. `loading` is true only while there is
// nothing to show yet: a later load() reads again in place, so the tab keeps its scroll position, its search and its open cards.
// `refreshing` is true while a read is out; `version` counts the reads that landed. The newest call wins.
export function useReferralsData(read) {
  const [data, setData] = useState(() => readLastList("referrals", ANY_WIDTH) || NOTHING);
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setRefreshing(true);
    const keep = startLastList("referrals", ANY_WIDTH);
    const safe = (path) => read(path).catch(() => FAILED);
    const [s, p, q, pay, inb] = await Promise.all([
      safe("/admin/referrals/stats"),
      safe("/admin/referrals/promoters?status=all"),
      safe("/admin/referrals/queue"),
      safe("/admin/referrals/payouts"),
      safe("/admin/referrals/inbound"),
    ]);
    if (mine !== seq.current) return;
    // A failed read is tracked apart from an empty result, per section.
    const next = {
      stats: s === FAILED ? null : s,
      promoters: p === FAILED ? [] : p.promoters || [],
      promotersMore: p !== FAILED && Boolean(p.hasMore),
      queue: q === FAILED ? [] : q.referrals || [],
      payouts: pay === FAILED ? [] : pay.payouts || [],
      inbound: { items: inb === FAILED ? [] : inb.items || [], step2: inb.step2 === true },
      errors: { stats: s === FAILED, promoters: p === FAILED, queue: q === FAILED, payouts: pay === FAILED, inbound: inb === FAILED },
    };
    setData(next);
    if (!Object.values(next.errors).includes(true)) keep(next);
    setVersion((v) => v + 1);
    setRefreshing(false);
  }, [read]);

  useEffect(() => {
    load();
  }, [load]);

  const known = version > 0;
  return { ...data, known, loading: !known && data === NOTHING, refreshing, version, load };
}
