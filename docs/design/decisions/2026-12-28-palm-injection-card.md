# 2026-12-28: The palm injection visit is a step-by-step card

The owner saw the drawing and answered: "Yes, go ahead and build it."

- One card (`client/src/components/protocols/PalmInjectionCard.jsx`) for all four visits, on the stop, on the visit's SOP and in the SOP library, the same for office and technician. The test visit has Bring, Check, Test and Finish; the two injection visits have Bring, Check, Mix, Inject and Finish; the follow-up has Bring, Check and Finish.
- On the general injection visit what was found picks the product. With no test or diagnosis there is no injection.
- Doses come from each product's label, held in `server/services/palm-injection-card.js`. They show in teaspoons, as a full push of the injector is 1 teaspoon. The low end of a range rounds up and the high end down, so a dose never leaves the label.
- Lethal bronzing: the technician counts the palms by clear trunk and the card gives the powder and the water.
- The sample for the test follows UF's own sawdust directions: two holes, on opposite sides.
- The card lists all of its equipment, so the Brief's Equipment row leaves those pieces out.
- No Arbor-OTC on coconut palms until the office confirms the label (owner 2026-12-28). The card says it where the palms are counted, on both injection visits, and the program says it too. The other products and the rule about fruit or nuts anyone eats, sells or gives away did not change.
- A finished visit keeps the words saved that day. The PDF keeps the full written steps.
