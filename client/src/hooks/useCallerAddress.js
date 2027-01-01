import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

const EMPTY = { text: null, picked: null, slots: [], status: 'idle', service: null };

// The customer's picked home: its place, and whose it is, so the length fits that home.
const homeQuery = (detail) => Object.fromEntries(Object.entries({ ...detail?.place, customerId: detail?.customer?.id, propertyId: detail?.selected_property_id }).filter(([, value]) => value != null));

// The service staff pick on the call card, the address of a caller who is not a customer yet, and the best times for them.
// Kept per call above the drawer, so minimizing the card or a second call never loses or mixes them.
export default function useCallerAddress(detail) {
  const [byCall, setByCall] = useState({});
  const seqRef = useRef({}); // the newest search of each call
  const callId = detail?.call_id;
  const own = byCall[callId] || EMPTY;
  const patch = useCallback((values) => setByCall((all) => ({ ...all, [callId]: { ...EMPTY, ...all[callId], ...values } })), [callId]);

  const serviceId = own.service?.id;
  const findTimes = useCallback(async (place, forService = serviceId) => {
    const query = { ...place, ...(forService && { serviceId: forService }) };
    const seq = (seqRef.current[callId] || 0) + 1;
    seqRef.current[callId] = seq;
    patch({ status: 'loading', slots: [] });
    try {
      const res = await adminFetch(`/admin/call-screen-pop/times?${new URLSearchParams(query)}`);
      if (!res.ok) throw new Error('times');
      const data = await res.json();
      if (seq !== seqRef.current[callId]) return;
      if (!query.leadId) patch({ status: 'ready', slots: data.best_slots || [] });
      else if (data.address) patch({ status: 'ready', slots: data.best_slots || [], picked: data.address });
      else patch({ status: 'unplaced' });
    } catch {
      if (seq === seqRef.current[callId]) patch({ status: 'error' });
    }
  }, [callId, patch, serviceId]);

  // An open lead's own address is searched as the card opens, once per call.
  const askedRef = useRef(new Set());
  const leadId = detail?.lead?.address ? detail.lead.id : null;
  useEffect(() => {
    if (!leadId || askedRef.current.has(callId)) return;
    askedRef.current.add(callId);
    void findTimes({ leadId });
  }, [callId, leadId, findTimes]);

  const type = (text) => { seqRef.current[callId] = (seqRef.current[callId] || 0) + 1; patch({ ...EMPTY, text, service: own.service }); };
  const pick = (parts) => {
    const line1 = [parts.line1 || parts.formatted, parts.line2].filter(Boolean).join(' ');
    const picked = { line1, city: parts.city, state: parts.state, zip: parts.zip, lat: parts.lat, lng: parts.lng };
    patch({ ...EMPTY, service: own.service, text: [line1, parts.city, parts.zip].filter(Boolean).join(', '), picked });
    if (parts.lat != null && parts.lng != null) void findTimes({ lat: parts.lat, lng: parts.lng });
  };

  // A lead's own address, still being placed or already placed, is searched again by its picked point or its id.
  // A customer's is the picked home.
  const { lat, lng } = detail?.place || {};
  const home = homeQuery(detail);
  const place = lat != null ? home : own.picked ? { lat: own.picked.lat, lng: own.picked.lng } : { leadId };
  const setService = (service) => {
    patch({ service, ...(lat != null && { status: 'loading', slots: [] }) });
    if (lat == null && ['loading', 'ready', 'error'].includes(own.status)) void findTimes(place, service?.id || null);
  };

  // A customer's service is searched as it is picked, and again at the next home picked on the card.
  useEffect(() => {
    if (lat != null && serviceId) void findTimes(home);
  }, [lat, lng, home.customerId, home.propertyId, serviceId, findTimes]);

  return {
    service: own.service,
    setService,
    text: own.text ?? (detail?.lead?.address || ''),
    picked: own.picked,
    slots: own.slots,
    status: own.status,
    type,
    pick,
    retry: () => findTimes(place),
  };
}
