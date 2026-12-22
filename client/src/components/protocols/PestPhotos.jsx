// admin-ui-standard: v1
// Pest ID pictures the owner approved. The facts are the Pest ID entry's own; our protocols are linked, never copied here. Rows
// start closed, so a long list stays short on a phone. A look-alike's picture sits beside its own when there is one.
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { adminFetch } from "../../lib/adminFetch";
import "./protocol-glance.css";

function Picture({ card }) {
  return <figure className="m-0 min-w-0">
    <img src={card.photoUrl} alt={card.name} loading="lazy" className="block aspect-square w-full rounded-[10px] object-cover" />
    <figcaption className="pt-1 text-[14px] font-bold">{card.name}</figcaption>
    {card.caption && <p className="m-0 text-[14px]">{card.caption}</p>}
  </figure>;
}

function LookAlikes({ card, cards }) {
  return card.confusedWith.map((other) => {
    const picture = cards.find((item) => item.subject === other.subject);
    return <div key={other.subject} className="space-y-2">
      <p className="m-0"><strong className="font-bold">Confused with {other.name}: </strong>{other.difference}</p>
      {picture && <div className="max-w-[160px]"><Picture card={picture} /></div>}
    </div>;
  });
}

export function PestPhoto({ card, cards = [], referencePath }) {
  return <details className="pg-tile">
    <summary className="flex min-h-[72px] cursor-pointer items-center gap-3 p-2 font-bold">
      <img src={card.photoUrl} alt="" loading="lazy" className="h-14 w-14 shrink-0 rounded-[10px] object-cover" />{card.name}
    </summary>
    <div className="space-y-3 p-3">
      <div className="max-w-[320px]"><Picture card={card} /></div>
      {card.looksLike.length > 0 && <div><strong className="font-bold">How to tell</strong><ul className="m-0 pl-5">{card.looksLike.map((line) => <li key={line}>{line}</li>)}</ul></div>}
      <LookAlikes card={card} cards={cards} />
      {card.handCheck && <p className="m-0"><strong className="font-bold">Hand check: </strong>{card.handCheck}</p>}
      {card.protocolTerm
        ? <Link className="inline-flex min-h-[44px] items-center font-bold pg-link underline" to={`${referencePath}?q=${encodeURIComponent(card.protocolTerm)}`}>What our protocol says</Link>
        : <p className="m-0">Not named in our protocols. Ask Adam before treating.</p>}
    </div>
  </details>;
}

/** The approved pictures for one SOP's service line. Nothing approved: nothing shows. A failed load says so. */
export default function SopPhotos({ line, referencePath = "/admin/today/reference" }) {
  const [state, setState] = useState({ cards: [] });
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
  if (state.failed) return <p role="status" className="m-0">Photos did not load.</p>;
  if (!state.cards.length) return null;
  return <section aria-label="Photo ID" className="space-y-3">
    <h3 className="m-0 text-[16px] font-bold pg-heading">Photo ID</h3>
    {state.cards.map((card) => <PestPhoto key={card.id} card={card} cards={state.cards} referencePath={referencePath} />)}
  </section>;
}
