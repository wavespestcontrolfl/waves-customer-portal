import { useCallback, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

const EMPTY = { text: null, picked: null, slots: [], status: 'idle' };

// The address staff pick on the call card for a caller who is not a customer yet, and the best times there.
// Kept per call above the drawer, so minimizing the card or a second call never loses or mixes them.
export default function useCallerAddress(detail) {
  const [byCall, setByCall] = useState({});
  const seqRef = useRef(0);
  const callId = detail?.call_id;
  const own = byCall[callId] || EMPTY;
  const patch = useCallback((values) => setByCall((all) => ({ ...all, [callId]: { ...EMPTY, ...all[callId], ...values } })), [callId]);

  const findTimes = useCallback(async (picked) => {
    const seq = ++seqRef.current;
    patch({ status: 'loading', slots: [] });
    try {
      const res = await adminFetch(`/admin/call-screen-pop/times?${new URLSearchParams({ lat: picked.lat, lng: picked.lng })}`);
      if (!res.ok) throw new Error('times');
      const data = await res.json();
      if (seq === seqRef.current) patch({ status: 'ready', slots: data.best_slots || [] });
    } catch {
      if (seq === seqRef.current) patch({ status: 'error' });
    }
  }, [patch]);

  const type = (text) => { seqRef.current += 1; patch({ ...EMPTY, text }); };
  const pick = (parts) => {
    const line1 = [parts.line1 || parts.formatted, parts.line2].filter(Boolean).join(' ');
    const picked = { line1, city: parts.city, state: parts.state, zip: parts.zip, lat: parts.lat, lng: parts.lng };
    patch({ ...EMPTY, text: [line1, parts.city, parts.zip].filter(Boolean).join(', '), picked });
    if (parts.lat != null && parts.lng != null) void findTimes(picked);
  };

  // Until staff touch the box, an open lead's own address and the times the server found for it stand.
  const untouched = own.text === null;
  return {
    text: untouched ? detail?.lead?.address || '' : own.text,
    picked: own.picked,
    slots: untouched ? detail?.best_slots || [] : own.slots,
    status: own.status,
    type,
    pick,
    retry: () => findTimes(own.picked),
  };
}
