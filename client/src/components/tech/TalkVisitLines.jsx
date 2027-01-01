// client/src/components/tech/TalkVisitLines.jsx
//
// The talk-first pest sheet's tip and blog post (owner 2026-12-26): one line each with its answer. A tap opens the choices
// under it; picking one closes it. Whether the customer was home is read from the note and never asked (owner 2027-01-01).
import React, { useEffect, useId, useRef, useState } from 'react';
import { customerHomeFromNote } from '../../lib/customer-home-words';
import { Button } from '../ui';

/** Keeps whether the customer was home in step with the note. `byHand`: an inspection asks who was on site, and a pick there stands.
 *  Answers the change that pick goes through. */
export function useCustomerFromNote({ byHand = false, note, value: shown, service, setForm }) {
  // What the sheet opened on: the page hands this sheet's own answer back as the stop's, which must not outlive the words.
  const [initial] = useState(service?.initialCustomerHome || '');
  const onChange = service?.driveway?.onCustomerHomeChange;
  const tell = useRef(onChange);
  tell.current = onChange;
  const heard = customerHomeFromNote(note);
  // A restored answer the words do not give was picked by hand.
  const picked = useRef(byHand && !!shown && shown !== (heard || initial));
  useEffect(() => {
    if (picked.current) return;
    setForm((prev) => (prev.customerHome === (heard || initial) ? prev : { ...prev, customerHome: heard || initial }));
    // Words taken back take the answer back from the stop's next sheet too.
    tell.current?.(heard || initial);
  }, [heard, initial, setForm]);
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
