# 2026-12-24 — A product's label opens over the stop

**Decision:** Label and Safety sheet, on a product opened from a stop, show the document inside the portal: one page at a time, larger or smaller, with a search that goes to the page and marks the words. A label with exactly one page on file opens there. With several, each is a button.

**Context:** Both opened a new tab on the maker's site, at page 1 of up to 100 pages. Step 4 of the one-screen stop (owner 2026-12-24).

**Reasoning:**
- PDF.js draws the pages (new package, owner approved 2026-12-24). A phone's own viewer inside a page may show only the first page and cannot be sent to a page. It downloads only when a document opens.
- The portal reads the file, because makers' sites refuse to be shown inside another page. It reads only the address in the catalog, through the reader the estimate attachments already use.
- The pages on file are `labelSections` (`protocol-product-documents.js`): exact name, registration, form and address. A changed label has no pages on file until someone reads it again.
- With several pages on file the portal cannot tell which one the technician needs, so it does not choose.
- Some makers refuse the portal too. The screen says so and links to the document's own site, which stays available for every document.

**Not covered:** the links in the SOP, the Protocols page and the field reference still open a new tab.

**Revisit if:** technicians mostly end up on the document's own site.
