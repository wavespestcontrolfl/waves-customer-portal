# 2026-12-24: Say the estimate

**Decision.** Create estimate opens on one quick screen for the office and for technicians (`client/src/components/estimates/EstimateTalkPanel.jsx`). One box finds the customer, then the same kind of box takes what they need, by voice, typing or tapping. Prices show by themselves. Quick and Details are its two sections, in the same row other screens use. Details is the full form and holds the same estimate.

**Context.** Owner: "The whole idea of this is to have less clicks for the tech", "text to talk also offers a search bar within it", "Yes, I'm good with a swipe", "Yes, they can give discounts", "allow the tech to write notes to the client". The old form was about eight phone screens long.

**Reasoning**
- Every service is listed as soon as the screen opens, because a technician may not know all of them. The list closes once one is on the estimate, and a tap on the box brings it back. Everyday words count: "rats" finds rodent trapping.
- Words are matched against one list (`estimateServiceCatalog.js`), with no AI call. A near miss is asked about, and anything not understood is shown, never dropped.
- What was said is not printed back. The services on the list show it, and only words that matched nothing are named.
- Back goes to Schedule for a technician, because the Today page is being retired.
- Prices and Send wait while a question is open, so nobody reads out a price that is still a guess.
- Discounts are rows like the services (owner: "they need to render the same way"), and swipe the same way. WaveGuard shows at every level and nobody edits it (owner: "auto-applied and not editable"): the server sets it from the number of plans, the ones the customer already has included.
- Swipe left shows Remove, and Undo brings the service back. The opened row has the same Remove for a mouse or keyboard. There is no swipe right: what is on the list is kept.
- A row shows the price per application after WaveGuard. No monthly figures.
- A commercial property prices here too. The lookup or the word "commercial" sets it, pest and rodent plans ask the kind of business (it sets the visits), and anything without a commercial price is an office quote that cannot be sent.
- The property lookup costs money, so it starts when a service is picked, not when the screen opens.
- A technician gives set discounts from the Discounts list only (`GATE_TECH_ESTIMATE_DISCOUNTS`, off by default). The server reads the amount; the browser sends only the name.
- The note shows on the customer's estimate page and PDF. Notes saved before this were never shown there, so they stay hidden until somebody edits them.
- Technicians have Send and Preview, like the office (owner 2026-12-26: "they should have preview"). Preview is the customer's page, monthly prices included.

**Not here yet.** Area add-ons and per-line price changes stay in Details.

**Revisit if** the box often mishears a service (add the word to the list), or technicians keep opening Details for the same thing.
