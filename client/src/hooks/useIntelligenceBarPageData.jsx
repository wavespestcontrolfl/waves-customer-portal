import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

const PageDataContext = createContext(null);

// `pathname`: the page on screen. A saved result is news only to the page it was
// saved on, never to one opened later.
export function IntelligenceBarPageDataProvider({ pathname = null, children }) {
  const [scopes, setScopes] = useState([]);
  const [mutation, setMutation] = useState(null);
  const notifyMutation = useCallback((value) => setMutation({ pathname, value }), [pathname]);
  const lastMutation = mutation?.pathname === pathname ? mutation.value : null;
  // Where a record open over the page wants the Ask Waves box (it covers the page's own).
  const [askSlot, setAskSlot] = useState(null);
  // Closes that record. Its box is not inside it for React, so the record never sees a link followed there.
  const closeRecordRef = useRef(null);
  // Hands a photo picked in the Schedule search, and its words, to the Waves AI box. Returns false when the box is busy.
  const askPhotoRef = useRef(null);
  // The bell's Explain: asks the Waves AI box about one alert. Returns false when the box holds a draft or a running question.
  const askAlertRef = useRef(null);
  const value = useMemo(() => ({ pageData: (scopes.filter(scope => scope.overlay).at(-1) || scopes.at(-1))?.data || null,
    setScopes, askSlot, setAskSlot, closeRecordRef, askPhotoRef, askAlertRef, lastMutation, notifyMutation }), [scopes, askSlot, lastMutation, notifyMutation]);
  return <PageDataContext.Provider value={value}>{children}</PageDataContext.Provider>;
}

// Only identifiers and the viewed date belong here, never cached customer facts.
export function usePublishIntelligenceBarPageData({ customer_id = null, property_id = null, estimate_id = null, appointment_id = null, product_id = null, invoice_id = null, lead_id = null, viewed_date = null, overlay = false }) {
  const setScopes = useContext(PageDataContext)?.setScopes;
  const owner = useRef({});
  useEffect(() => {
    if (!setScopes) return undefined;
    const scope = { owner: owner.current, overlay, data: { customer_id, property_id, estimate_id, appointment_id, product_id, invoice_id, lead_id, viewed_date } };
    setScopes(current => [...current.filter(item => item.owner !== scope.owner), scope]);
    // Closing a record overlay restores the still-mounted page context. A
    // departed page is removed, so stale identifiers cannot be resurrected.
    return () => setScopes(current => current.filter(item => item.owner !== scope.owner));
  }, [setScopes, customer_id, property_id, estimate_id, appointment_id, product_id, invoice_id, lead_id, viewed_date, overlay]);
}

// Mounted inside a list row's open details, so the id goes with the question
// only while those details are on screen (a filter or page change can drop the row).
export function OpenRecordForAsk(ids) {
  usePublishIntelligenceBarPageData(ids);
  return null;
}

export function useIntelligenceBarPageData() {
  return useContext(PageDataContext)?.pageData;
}

// Record overlays host the shell's Ask Waves box and refresh only a matching
// saved result. These client notifications trigger reads, never authorize writes.
export function useIntelligenceBarActions() {
  return useContext(PageDataContext) || {};
}
