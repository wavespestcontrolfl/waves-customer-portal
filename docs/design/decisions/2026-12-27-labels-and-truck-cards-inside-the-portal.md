# 2026-12-27: Labels, safety sheets and truck cards open inside the portal

**Decision:** A product's label and safety sheet open in the viewer a stop already has (`StopDocument.jsx`) from an SOP, the product search, the mixing sheet and its label list, the Mix pop-up and the emergency contacts. A label page or a quoted rate opens at its page. The truck cards have Open, Download and Share in place of Print; what they give is the sheet on the screen, with "In stock only" as it is set. Print is inside Open on a computer.

**Context:** Owner, 2026-12-27, answering "Yes" to: truck cards get Open, Download and Share, and labels and safety sheets open inside the portal like on a stop.

**Reasoning:** The phone app cannot print a page, and a link to another site leaves the app. The screen and the PDF of a truck card read one file (`shared/truck-cards.cjs`), so a warning cannot show on one and not the other. The viewer names the file the screen shows, and the server opens that one or none: an SOP saved with a finished visit never opens a newer label as its own.

**Still a link:** a product with no label on file goes to EPA's own search page, which is not a document. A file its maker will not hand over says so and links to the maker's site.
