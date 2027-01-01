// client/src/components/tech/TalkVisitLines.jsx
//
// The talk-first pest sheet's customer, tip and blog post (owner 2026-12-26): one line each with its answer. A tap opens
// the choices under it; picking one closes it. The customer line fills in from the note until the technician picks.
import React, { useEffect, useId, useRef, useState } from 'react';
import { customerHomeFromNote } from '../../lib/customer-home-words';
import { Button } from '../ui';
import { CustomerHomeSection } from './FastCompleteReport';
import { customerHomeLineText } from '../../lib/customer-home-choices';
import { useDraftRestored } from '../../hooks/useSheetDraft';

/** Keeps the customer answer in step with the note. Answers the change the line's own picks go through. */
export function useCustomerFromNote({ enabled, note, value: shown, service, setForm }) {
  // What the sheet opened on: the page hands this sheet's own answer back as the stop's, which must not outlive the words.
  const [initial] = useState(service?.initialCustomerHome || '');
  const onChange = service?.driveway?.onCustomerHomeChange;
  const tell = useRef(onChange);
  tell.current = onChange;
  const heard = enabled ? customerHomeFromNote(note) : '';
  // A restored answer the words do not give was picked by hand.
  const picked = useRef(useDraftRestored() && shown !== (heard || initial));
  useEffect(() => {
    if (!enabled || picked.current) return;
    setForm((prev) => (prev.customerHome === (heard || initial) ? prev : { ...prev, customerHome: heard || initial }));
    // Words taken back take the answer back from the stop's next sheet too.
    tell.current?.(heard || initial);
  }, [enabled, heard, initial, setForm]);
  return (value) => {
    picked.current = true;
    setForm((prev) => ({ ...prev, customerHome: value }));
    tell.current?.(value);
  };
}

function TalkLine({ label, value, locked, children }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="tech-product-line" role="group" aria-label={label}>
      <Button
        type="button" variant="secondary" disabled={locked} aria-expanded={open} aria-controls={open ? id : undefined}
        className="tech-visit-action tech-visit-product tech-visit-product-tile" onClick={() => setOpen((was) => !was)}
      >
        <span className="tech-talk-line-label">{label}</span>
        <span className="tech-talk-line-value">{value}</span>
      </Button>
      {open && <div id={id}>{children(() => setOpen(false))}</div>}
    </div>
  );
}

/** One line on every service's sheet (owner 2026-12-27). An answer the visit waits for (`required`) keeps its
 *  choices open. */
export function VisitCustomer({ value, locked, onChange, required = false, ...section }) {
  if (required) return <CustomerHomeSection {...section} value={value} locked={locked} onChange={onChange} />;
  return (
    <TalkLine label="Customer home?" value={customerHomeLineText(value) || 'Not answered'} locked={locked}>
      {(close) => <CustomerHomeSection value={value} locked={locked} onChange={(next) => { onChange(next); close(); }} />}
    </TalkLine>
  );
}

const tipOf = (library, id) => [...(library?.groups || []).flatMap((group) => group.tips || []), ...(library?.more || [])].find((tip) => tip.id === id);

/** `tip(onPicked)` / `blog(onPicked)`: the sheet's own pickers, null when not offered. */
export function TipAndBlogLines({ library, form, locked, tip, blog }) {
  return (
    <>
      {tip && <TalkLine label="Tip" value={form.customTip || tipOf(library, form.tipId)?.label || ''} locked={locked}>{tip}</TalkLine>}
      {blog && <TalkLine label="Blog" value={form.blogPost?.title || ''} locked={locked}>{blog}</TalkLine>}
    </>
  );
}
