# Waves customer-facing design brief

How customer pages should feel, and what each one is for. Sizes, colors, components and spacing are in the [customer page style guide](customer-doc-style-guide.md); when the two disagree, the style guide wins. Staff screens follow the [admin UI contract](admin-ui-consistency-contract.md) instead. Never mix the two.

## Where it applies

Estimates, invoices and payment, booking, appointments, the customer portal (`/`), service reports, review requests, customer emails and any page a text message links to.

These keep their own look:

- Official compliance documents, such as WDO reports and termite certificates (owner 2026-07-16).
- Generated PDFs, which use the Field layout in the style guide.
- The `?website=1` estimate embed.

Each page chooses glass through `useGlassSurface(active)`. Check the page before changing its theme.

## Principles

Every page also follows [the speed rules](../speed-rules.md).

1. **Earn trust quickly.** A homeowner is deciding whether to let Waves into their home. Be clear, warm and specific.
2. **Ask for one decision per page.** Give the main action the gold button. Keep everything else quieter.
3. **Start on the phone.** Design at 390px first.
4. **Use the homeowner's words.** Write "lawn fertilizer", not "agronomic nitrogen amendment". Write "We'll be out Tuesday morning", not "Your technician has been dispatched".
5. **Show real photos.** Use Waves trucks, the team and Southwest Florida homes, not stock images.
6. **Leave out the clutter.** Follow "No clutter" at the top of the [style guide](customer-doc-style-guide.md).

## Look

- **Glass:** frosted cards over one shared background, for every customer page (owner 2026-07-17). The estimate is the template (owner 2026-09-04).
- **Navy:** `#04395E` (`COLORS.glassNavy`) for headings and for text on gold. `#1B2C5B` belongs to the marketing site.
- **Gold:** `#FFD700` for the main action. The estimate page keeps its own gold in `components/estimate/tokens.js`.
- **Bright blue:** `#009CDE` is for fills and accents. On white it reaches only 3.1:1, too faint for body or button text. Use navy or `#065A8C` for text.
- **Type:** the system font stack. Do not add Anton, Luckiest Guy, Baloo or serif headings to glass pages.
- **Text size:** 16px for paragraphs and inputs, 14px minimum for everything else.
- **Buttons:** sentence case (owner 2026-09-11). The main action is 48px tall; every other control is at least 44px.
- **Choices:** plain rows with a round check, never chips or pills (owner 2026-12-28, "chips need to be off the portal"). Chips already on other pages stay until the owner has seen them.
- **Status chips:** none on customer pages (owner 2026-09-04). Say the status in words. The plan and savings badges on estimates stay.
- **Footer:** the one shared footer from `WavesShell`. Pages do not add their own.

Import shared values from `theme-doc.js` or `theme-brand.js`. Do not declare a local palette. `npm run check:portal-brand` checks text size, weight, fonts, palettes and emoji.

## Words

Follow the compliance language rules in [AGENTS.md](../../AGENTS.md): never call a pesticide "safe", and say "EPA-registered", never "EPA-approved".
