import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { dropOldPicks, missedPicksNote, pickLineFor, pickSlugs } from '../../lib/visit-rates';

const WAIT_MS = 6000;
const late = () => new Promise((_, reject) => { setTimeout(() => reject(new Error('late')), WAIT_MS); });

async function check(visitId, line, slugs) {
  const res = await Promise.race([adminFetch(`/tech/snap-id/visit/${visitId}/uses?slugs=${slugs.join(',')}`), late()]);
  if (res.ok) dropOldPicks(visitId, line, (await res.json()).uses);
}

/** True once what Diagnose's Use picked was checked against the visit as it is now. With no answer the picks stand: the finish screen has
 *  its own warnings, and a pick must not vanish for a weak signal. */
export default function useCheckedPicks(visitId, line) {
  const key = `${visitId} ${line}`;
  const [checked, setChecked] = useState(null);
  useEffect(() => {
    const slugs = pickSlugs(visitId, line);
    let here = true;
    if (slugs.length) check(visitId, line, slugs).catch(() => {}).then(() => here && setChecked(key));
    return () => { here = false; };
  }, [visitId, line, key]);
  return checked === key || !pickSlugs(visitId, line).length;
}

/** The full form's own line: what was picked in Diagnose for this visit, still holds, and is not on the form. */
export function useMissedPicksNote({ id, serviceType }, products, onForm) {
  return useCheckedPicks(id, pickLineFor(serviceType)) ? missedPicksNote(id, serviceType, products, onForm) : null;
}
