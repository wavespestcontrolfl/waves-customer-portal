# 2026-12-24: Say the estimate

**Decision.** Create estimate opens on one quick screen for the office and for technicians (`client/src/components/estimates/EstimateTalkPanel.jsx`). One box finds the customer, then the same kind of box takes what they need, by voice, typing or tapping. Prices show by themselves. The full form is one tap away under All details and holds the same estimate.

**Context.** Owner: "The whole idea of this is to have less clicks for the tech", "text to talk also offers a search bar within it", "Yes, I'm good with a swipe", "Yes, they can give discounts", "allow the tech to write notes to the client". The old form was about eight phone screens long.

**Reasoning**
- The box lists every service while it is empty, because a technician may not know all of them. Everyday words count: "rats" finds rodent trapping.
- Words are matched against one list (`estimateServiceCatalog.js`), with no AI call. A near miss is asked about, and anything not understood is shown, never dropped.
- Prices and Send wait while a question is open, so nobody reads out a price that is still a guess.
- Swipe left shows Remove, and Undo brings the service back. The opened row has the same Remove for a mouse or keyboard. There is no swipe right: what is on the list is kept.
- A row shows the price per application after WaveGuard. No monthly figures.
- The property lookup costs money, so it starts when a service is picked, not when the screen opens.
- A technician gives set discounts from the Discounts list only (`GATE_TECH_ESTIMATE_DISCOUNTS`, off by default). The server reads the amount; the browser sends only the name.
- The note shows on the customer's estimate page and PDF. Notes saved before this were never shown there, so they stay hidden until somebody edits them.
- Technicians have Send and no Preview: the customer page shows monthly prices, which technicians do not see.

**Not here yet.** Area add-ons, commercial properties and per-line price changes stay in All details.

**Revisit if** the box often mishears a service (add the word to the list), or technicians keep opening All details for the same thing.
