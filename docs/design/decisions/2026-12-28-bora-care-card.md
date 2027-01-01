# 2026-12-28: The Bora-Care job is a step-by-step card

The owner saw the drawing, answered the open questions and said to build it. He asked for plainer words, no obvious lines and no fish tank line.

- One card (`client/src/components/protocols/BoraCareCard.jsx`) on the stop, on the visit's SOP and in the SOP library, the same for office and technician.
- First the place: Attic, Framing or Crawlspace. Then Bring, Check, Mix, Spray and Finish.
- No FlowZone (owner). 1 gallon or less goes in the B&G, more goes in the 12V Bora-Care attic sprayer.
- The respirator is a must in attics (owner). The label does not ask for one. The card lists it for crawlspaces too, which are also closed in.
- The second coat goes on trouble areas (owner) and on wood with only 1 or 2 sides showing (label). It has its own box, and its mix is added to the total.
- The facts are from the label EPA accepted on September 24, 2025. On framing, 1 gallon covers 400 sq ft of stud wall, which is 200 ft of wall sprayed 2 ft up. The 2023 label said 400 ft of wall.
- An attic's gallons are the Complete sheet's own (`plannedMixGallons`).
- Signed paperwork is not a line on the card (owner). The appointment warns when the agreement is missing (`VisitAgreementBanner.jsx`). It does not know Florida's consumer notice (FDACS-13692), so the card shows one red line only when that is not on file.
- Bora-Care has its own safety rules, on the Brief and in its SOP; the termite program's are about trenching. Pest visits with their own rules still show the program's in the SOP.
- Left open: what state paperwork new framing needs.
- Since 2026-12-30 the attic sprayer has a picture made with ChatGPT (owner: "use ChatGPT", then "Yes" to the picture), until there is a photo of the real one.
- A finished visit keeps the words saved that day. The PDF keeps the full written steps.
- Since 2026-12-30 it asks for no moisture reading and lists no moisture meter (owner: "take the moisture reading off").
- Since 2027-01-01 no plastic goes down in an attic, and the card no longer names ducts or insulation. The owner: "it wouldn't be for an attic ... That'd be way too difficult." The EPA label (64405-1, 2026-12-29) says to cover surfaces below "overhead interior areas of homes, apartment buildings, etc." with "plastic sheeting or other material"; it names neither ducts nor attics, and does not exempt attics. The crawlspace card and the plan (a room or garage) say to put a drop cloth under wood sprayed overhead.
