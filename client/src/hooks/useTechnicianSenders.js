import { useCallback, useEffect, useMemo, useState } from "react";
import { ALL_NUMBERS } from "../constants/phoneNumbers";
import { adminFetch } from "../utils/admin-fetch";

// The five office numbers. The server allows a technician these and their own line, no other.
const OFFICE = ALL_NUMBERS[0].numbers;

// The numbers a composer offers: every one for the office login; for a technician, their own Waves
// number first, then the offices (owner 2026-12-21). A technician's composer never keeps another
// number: it is cleared, and `ask` changes so the composer asks the server for one again.
export default function useTechnicianSenders(isTechnician, { fromNumber, setFromNumber, setThreadLock }) {
  const [own, setOwn] = useState(undefined); // undefined = not known (loading or a failed read)
  const [ask, setAsk] = useState(0);
  useEffect(() => {
    if (!isTechnician) return undefined;
    let live = true;
    adminFetch("/tech/line").then((d) => { if (live) setOwn(d?.line || null); }).catch(() => {});
    return () => { live = false; };
  }, [isTechnician]);
  const groups = useMemo(() => {
    if (!isTechnician) return ALL_NUMBERS;
    const mine = own ? [{ group: "Your number", numbers: [{ number: own.number, formatted: own.formatted, label: "Your Waves number" }] }] : [];
    return [...mine, { group: "Office", numbers: OFFICE }];
  }, [isTechnician, own]);
  // The number when it may be used, else undefined: the composer never puts back a number cleared below.
  // Nothing is ruled out until the own line is known.
  const usable = useCallback((number) => (!isTechnician || own === undefined
    || groups.some((g) => g.numbers.some((n) => n.number === number)) ? number : undefined), [isTechnician, own, groups]);
  const blocked = Boolean(fromNumber) && !usable(fromNumber);
  useEffect(() => {
    if (!blocked) return;
    setThreadLock(null);
    setFromNumber("");
    setAsk((n) => n + 1);
  }, [blocked, setThreadLock, setFromNumber]);
  return { groups, ask, usable };
}
