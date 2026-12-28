// admin-ui-standard: v1
// Pest ID pictures the owner approved. One opens its facts: they are the Pest ID entry's own, and our protocols are linked, never copied here.
import React, { useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { Section } from "../schedule/SlideParts";
import { Slide } from "../schedule/SlideRow";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import { stepLink } from "./sopGroups";

// A look-alike's own picture sits under its difference, when there is one.
function LookAlike({ other }) {
  return <>
    {other.name}: {other.difference}
    {other.photoUrl && <img src={other.photoUrl} alt={other.name} loading="lazy" className="mt-2 block max-h-40 max-w-full rounded-[10px]" />}
  </>;
}

function PestPhotoSheet({ card, layer, onStep, onClose }) {
  const step = card.protocol;
  return (
    <InfoSheet title={card.name} note={card.caption} layer={layer} onClose={onClose}>
      <img src={card.photoUrl} alt={card.name} className="block max-h-[420px] max-w-full rounded-[14px]" />
      <SheetRows title="Look for" lines={card.looksLike} />
      <SheetRows title="Not to be confused with" lines={card.confusedWith.map((other) => <LookAlike key={other.subject} other={other} />)} />
      <SheetRows title="Hand check" lines={[card.handCheck]} />
      <SheetRows title="Field notes" lines={[card.fieldNotes]} />
      {step
        ? <RowCard><OpenRow name="Our protocol" {...(onStep ? { onOpen: () => onStep(step) } : { to: stepLink(step) })} /></RowCard>
        : <p className="m-0">Not named in our protocols. Ask Adam before treating.</p>}
    </InfoSheet>
  );
}

/** The approved pictures of one service line, or with no `line` those `only` takes. Nothing approved: nothing shows. A failed load says so.
 *  `layer`: that of the sheet they are in, when it is not the usual one. `onStep` opens the step of our protocols that names a pest. Without it the step is a link to SOPs. */
export default function SopPhotos({ line = "", only = () => true, hidden = false, layer, onStep }) {
  const [state, setState] = useState({ cards: [] });
  const [open, setOpen] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    adminFetch(`/admin/protocols/photos?line=${line}`, { signal: controller.signal })
      .then(async (res) => {
        const cards = res.ok && (await res.json()).photos;
        // Anything but a list is a failed load: the pictures must never take the SOP down with them.
        if (!Array.isArray(cards)) throw new Error();
        setState({ cards });
      })
      .catch((err) => { if (err.name !== "AbortError") setState({ cards: [], failed: true }); });
    return () => controller.abort();
  }, [line]);
  if (hidden) return null;
  if (state.failed) return <p role="status" className="m-0">Photos did not load.</p>;
  const cards = state.cards.filter(only);
  if (!cards.length) return null;
  return <>
    <Section key={cards[0].id} title="Photos">
      {cards.map((card) => <Slide key={card.id} picture={<img src={card.photoUrl} alt="" loading="lazy" className="slide-photo" />} name={card.name} note={card.caption} onOpen={() => setOpen(card)} />)}
    </Section>
    {open && <PestPhotoSheet card={open} layer={layer} onStep={onStep} onClose={() => setOpen(null)} />}
  </>;
}
