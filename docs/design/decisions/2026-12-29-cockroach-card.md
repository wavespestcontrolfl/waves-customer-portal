# 2026-12-29: A cockroach visit is a step-by-step card

**Decision:** A German roach treatment, a vehicle, and the second visit of either show Bring, Check, Mix, Treat and Finish in place of the written steps, on the stop, on the visit's SOP and in the SOP library, the same for office and technician (`client/src/components/protocols/RoachCard.jsx`, `server/services/roach-card.js`).

**Context:** Asked what the Brief still lacked, the owner answered: "I think we just have German in vehicle, right? Do the cockroach next." The words were dictated.

**Reasoning:**
- Cockroach Treatment is sold for a home or a vehicle, two visits each, so the second visit has its own steps. On it, what the technician sees picks the next step: no live roaches goes to Finish with no spray.
- Native has no card: the owner named only German and vehicle. The German or Native pick on the visit stays, and a native visit keeps its written steps and its full equipment list.
- Every amount comes from the cockroach program in `protocols.json`. No rate or product changed.
- Replaced 2027-01-01 by [48 hours](2027-01-01-cockroach-mix-48-hours.md): "Do not keep the mix overnight" was the flea card's line for the same Antapex tank.
- In a vehicle the vacuum is not optional: the program vacuums before any product.
- The card lists all of its equipment, so the Brief's Equipment row leaves those pieces out.
- A finished visit keeps the words saved that day. The PDF keeps the full written steps.

**Revisit if:** native roaches become common, or the pick is taken off the visit.
