import { useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";

const UNREAD = { alert: "Yearly limit could not be checked." };

/**
 * How much of a product's yearly limit this visit's property has used, with the picked rate per 1,000 sq ft on top. Only words: the mix
 * stays (owner 2026-12-26). `known`: the card's own answer for this rate, when it has one; nothing is asked then.
 */
export default function useYearUse({ visitId, productId, rate = 0, unit = "", known }) {
  const [read, setRead] = useState({ rate: null, yearUse: null });
  useEffect(() => {
    if (!visitId || known !== undefined) return undefined;
    let current = true;
    // A slide or a typed rate settles first.
    const timer = setTimeout(async () => {
      const picked = Number(rate) > 0 ? { rate, unit } : {};
      const res = await adminFetch(`/admin/schedule/${visitId}/year-use?${new URLSearchParams({ productId, ...picked })}`).catch(() => null);
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (current) setRead({ rate, yearUse: body ? body.yearUse : UNREAD });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [visitId, productId, rate, unit, known]);
  if (known !== undefined) return known;
  // The last strength's answer is never shown for this one.
  return read.rate === rate ? read.yearUse : null;
}
