// admin-ui-standard: v1
// Pest ID pictures the owner approved. One opens its facts: they are the Pest ID entry's own, and our protocols are linked, never copied here.
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { Section } from "../schedule/SlideParts";
import { Slide } from "../schedule/SlideRow";
import { Button, Card, Sheet, SheetBody, SheetHeader, UiSurface } from "../ui";
import SheetRows from "./SheetRows";

// A look-alike's own picture sits under its difference, when there is one.
function LookAlike({ other }) {
  return <>
    {other.name}: {other.difference}
    {other.photoUrl && <img src={other.photoUrl} alt={other.name} loading="lazy" className="mt-2 block max-h-40 max-w-full rounded-[10px]" />}
  </>;
}

export function PestPhotoSheet({ card, referencePath, onClose }) {
  return (
    <Sheet open swipeToClose onClose={onClose} width="lg" ariaLabel={card.name}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 break-words text-18 font-medium text-zinc-900">{card.name}</h2>
          {card.caption && <div className="text-14 text-ink-secondary">{card.caption}</div>}
        </div>
        <Button variant="ghost" density="comfortable" onClick={onClose} className="shrink-0">Close</Button>
      </SheetHeader>
      <SheetBody>
        <UiSurface density="comfortable" className="space-y-5 text-16 text-zinc-900">
          <img src={card.photoUrl} alt={card.name} className="block max-h-[420px] max-w-full rounded-[14px]" />
          <SheetRows title="Look for" lines={card.looksLike} />
          <SheetRows title="Not to be confused with" lines={card.confusedWith.map((other) => <LookAlike key={other.subject} other={other} />)} />
          <SheetRows title="Hand check" lines={[card.handCheck]} />
          <SheetRows title="Field notes" lines={[card.fieldNotes]} />
          {card.protocolTerm
            ? <Card><Link className="flex min-h-12 items-center justify-between gap-3 px-4 font-medium text-zinc-900 no-underline u-focus-ring" to={`${referencePath}?q=${encodeURIComponent(card.protocolTerm)}`}>Our protocol<ChevronRight size={18} aria-hidden /></Link></Card>
            : <p className="m-0">Not named in our protocols. Ask Adam before treating.</p>}
        </UiSurface>
      </SheetBody>
    </Sheet>
  );
}

/** The approved pictures of one service line, or with no `line` those `only` takes. Nothing approved: nothing shows. A failed load says so. */
export default function SopPhotos({ line = "", only = () => true, hidden = false, referencePath = "/admin/today/reference" }) {
  const [state, setState] = useState({ cards: [] });
  const [open, setOpen] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    adminFetch(`/admin/protocols/photos${line && `?line=${line}`}`, { signal: controller.signal })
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
    {open && <PestPhotoSheet card={open} referencePath={referencePath} onClose={() => setOpen(null)} />}
  </>;
}
