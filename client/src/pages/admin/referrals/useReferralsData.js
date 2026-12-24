// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";

const FAILED = Symbol("failed");
const NOTHING = { stats: null, promoters: [], promotersMore: false, queue: [], payouts: [], inbound: { items: [] }, errors: {} };

// Every read of the Referrals page except Settings. `loading` is true only until the first answer: a later
// load() reads again in place, so the tab keeps its scroll position, its search and its open cards.
// `refreshing` is true while a read is out; `version` counts the reads that landed. The newest call wins.
export function useReferralsData(read) {
  const [data, setData] = useState(NOTHING);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const [month, setMonth] = useState({ figures: null, failed: false });
  const seq = useRef(0);
  const monthSeq = useRef(0);

  const loadMonth = useCallback(() => {
    const mine = ++monthSeq.current;
    setMonth((m) => ({ ...m, failed: false }));
    read("/admin/referrals/analytics")
      .then((figures) => mine === monthSeq.current && setMonth({ figures, failed: false }))
      .catch(() => mine === monthSeq.current && setMonth((m) => ({ ...m, failed: true })));
  }, [read]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setRefreshing(true);
    loadMonth();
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
    setData({
      stats: s === FAILED ? null : s,
      promoters: p === FAILED ? [] : p.promoters || [],
      promotersMore: p !== FAILED && Boolean(p.hasMore),
      queue: q === FAILED ? [] : q.referrals || [],
      payouts: pay === FAILED ? [] : pay.payouts || [],
      inbound: { items: inb === FAILED ? [] : inb.items || [], step2: inb.step2 === true },
      errors: { stats: s === FAILED, promoters: p === FAILED, queue: q === FAILED, payouts: pay === FAILED, inbound: inb === FAILED },
    });
    setVersion((v) => v + 1);
    setRefreshing(false);
    setLoading(false);
  }, [read, loadMonth]);

  useEffect(() => {
    load();
  }, [load]);

  return { ...data, loading, refreshing, version, month: month.figures, monthFailed: month.failed, load, loadMonth };
}
