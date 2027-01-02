// client/src/components/tech/useStopPart.js
import { useEffect, useRef } from 'react';

/** Until the page's form is up there is no completion to send, so Done waits for it. */
export const NO_PART = { missing: 'Loading…', touched: false, action: null, cannot: false };

// What the lawn form says to a stop's sheet: what it still needs, whether anything was touched, and its completion on Send.
export function useStopPart(stop, { missing, touched, barAction, buildBody, setForm }) {
  const note = stop?.note;
  useEffect(() => { if (note !== undefined) setForm((prev) => (prev.note === note ? prev : { ...prev, note })); }, [note, setForm]);
  const onPart = stop?.onPart;
  // Its own step before Done (Confirm photos), on the same button as on the lawn sheet. A missing photo has Add at its slot: Done stays Done.
  const latest = useRef(barAction);
  latest.current = barAction;
  const { label, disabled = false } = barAction?.addsPhoto ? {} : barAction || {};
  useEffect(() => {
    onPart?.({ missing, touched, action: label ? { label, disabled, onAction: () => latest.current?.onClick?.() } : null });
  }, [onPart, missing, touched, label, disabled]);
  useEffect(() => { if (stop) stop.bodyRef.current = buildBody; });
  // Left open, its page goes away. Added back, the stop waits for the new page: this one's completion is out of date.
  useEffect(() => () => onPart?.(NO_PART), [onPart]);
}
