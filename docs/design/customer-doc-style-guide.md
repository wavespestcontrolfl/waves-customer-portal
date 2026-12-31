# Customer Document Pages — Style Guide

**No clutter (owner 2026-12-26).** This covers the signed-in portal, the sign-in page, customer emails and every customer document (estimate, pay, receipt, contract, report, letters, booking).

- The estimate page keeps its fuller look (owner 2026-12-26, `decisions/2026-12-26-estimate-old-look-back.md`). Do not trim it under this rule.
- Say each thing once. A heading, a chip and a sentence that say the same thing become one heading.
- Show no row of zeros and no count the customer does not act on. Keep a zero that answers their question, such as $0.00 owed.
- Put no dot, tag or box around plain words. Say the status in words.
- Say a failure once, in one line with the way to fix it. Never show a failed or missing number as zero.
- Use the homeowner's words, never a name from our code or systems.
- Never cut prices, what is included, dates, deadlines, legal terms, permission wording for texts and calls, or product and safety information. Shorter words must still be true.
- When you write or change words on a customer page, load the `better-microcopy` skill. New customer wording waits for Adam.

## Charts (McKinsey style, owner 2026-12-28)

This covers every chart of a customer's own numbers, on the web and in a PDF ([decision](decisions/2026-12-28-mckinsey-style-charts-everywhere.md)). Admin charts follow rule 24 of the [admin contract](admin-ui-consistency-contract.md).

- Open with the point in one full sentence: "Water was 0.9\" below the weekly target", never "Water Gap". The chart's name goes in the gray line under it.
- Fixed rules in `components/report/chartHeadlines.js` write the sentence from the chart's own numbers. It states what was measured. It never promises a result, and it never disagrees with a status shown on the same page. With nothing to say, the chart keeps its name.
- Say the point once: no status tag that repeats the headline.
- Things over time are a line, things compared are bars. Put the number beside its bar or point, and never let labels touch.
- Drawings that show no measurement, such as a treatment diagram, keep their titles.

## Field document standard (owner approved 2026-10-25)

The **Field** design is the layout of the PDFs: white cards on a pale blue
page and a soft blue band behind section headings (owner 2026-12-25,
`decisions/2026-12-25-customer-pdfs-white-cards.md`; staff documents keep white
paper), navy masthead rule, gold reference accent, ruled metadata and tables, and quiet
continuation/footer treatment. It applies to every generated customer PDF:
service and project reports, proposals and estimates, invoices/receipts,
account statements, agreements, prep guides, treatment records, annual-plan
summaries, warranties, price-change/rate-review notices and service/program
outlines.

**Web pages keep their own layout (owner 2026-10-26):** "the glass UI should
have stayed as glass UI, like it was before"; the Field layout "should have
been the pdfs". The customer web pages (`/estimate`, `/report`, `/receipt`,
`/pay`, `/pay/statement`, `/contract`, `/prep`, rate notices, service outlines)
render no Field masthead or paper body. Field renders only inside the PDF
documents (`EstimateProposalDocument`, `ServiceReportDocument`, the pdfkit
builders) and in staff printouts.

- React: `FIELD_DOCUMENT` in `client/src/theme-doc.js` and the shared
  `components/FieldDocument.jsx` / `field-document.css` boundary. Use
  `FieldDocument` for standalone browser/PDF documents and `FieldDocumentBody`
  inside an existing customer page.
- PDFKit: `server/services/pdf/pdf-tokens.js` and `field-pdf.js` own the
  masthead, section rules, page accent and footer.
- Screen prose remains 16px, metadata 14px and sections 18px. Print uses a
  separate paper scale: 10pt prose, 9pt metadata and 11pt sections. Do not use
  the paper scale for screen text.
- Payment, signing, sharing and navigation controls retain the existing
  customer components. Keep them outside the document body when appropriate;
  `.waves-field-no-print` removes interactive controls from paper output.
  `.field-document-scroll` expands long terms for printing.
- Render existing records and approved snapshots. Do not rewrite signed
  artifacts, pricing or legal terms for presentation. The unsigned service
  report PDF cache version changes when its layout changes; existing estimate
  render pins remain authoritative.
- Preserve official WDO and permit/certificate forms. Product labels and SDS
  pages remain source documents, with Field used for authored covers only.
- Annual-plan PDFs summarize the current saved term. Current amount is not a
  proposed renewal price, and a provisional installation date or inferred
  cancellation deadline must not become a document fact.

The following shared customer-page rules continue to govern the surrounding
application and transaction controls. Field overrides glass-card treatment
inside the authored document body only.

### Staff document extension (owner approved 2026-10-26)

Employee policies, procedures, forms and acknowledgments use Field for their
reading body and generated PDF. The staff masthead is text-only: company name
and controlled-document identity, with no customer contact or license block.
The surrounding staff/admin library, editor, version selectors and action
controls retain their neutral styling. This document-body boundary also applies
when the reader is embedded in the admin Staff page. Issued wording, version
hashes, review dates, citations, acknowledgments and completed-record evidence
remain unchanged; uploaded originals retain their existing format.

Payroll stubs and tank-mix references use the same text-only staff masthead
inside their printable document bodies. Hours, pay and withholding values,
product quantities, eligibility rules and safety directions stay authoritative.
Staff estimate printing uses the canonical customer proposal projection from
the verified staff preview route; unsent drafts carry an explicit internal
draft marker. Print controls remain outside the paper, and the staff preview
stays inert before and after printing.

The tokened document surfaces — `/estimate/:token`, `/report/*`, `/prep`,
`/receipt`, `/pay`, `/pay/statement/:token`, `/contract`, `/service-outlines`,
`/lawn-care/what-is-included` — share one design system with a single source
of truth:

- **Web:** `client/src/theme-doc.js` (import `FS/FW/LH/SP/DOC/RADIUS/SHADOW`,
  `docButton/docInput/docCard/docHeading`, `DOC_EYEBROW`, `DOC_FONT`,
  `DOC_COLUMN`)
- **Print/PDFKit twin:** `server/services/pdf/pdf-tokens.js` (literal values —
  change BOTH files or web and print drift)
- **Tailwind pages** (`ServiceOutlinePage`, `LawnCareIncludedPage`) keep
  utility classes but only via `tailwind.config.js` `colors.waves.*` keys that
  mirror the same values.

New customer document pages must compose from these — no local palettes, no
ad-hoc font sizes.

## Type scale

One body stack: `DOC_FONT` = `'Inter', system-ui, sans-serif` (the glass
runtime forces the SF-clean family live; the authored value keeps print/PDF
coherent). Serif accents: `DOC_FONT_SERIF`.

| Token | px | Use |
|---|---|---|
| `FS.body` | 14 | default body, buttons, table cells |
| `FS.bodyLg` | 16 | primary prose paragraphs (owner D1 2026-09-05) |
| `FS.lead` | 16 | lead-ins and ALL text inputs (16 = no iOS focus zoom) |
| `FS.sub` | 18 | sub-headings, intro lines |
| `FS.h4/h3/h2/h1` | 16/20/26/40 | headings (see `docHeading(level)`); the glass sheet renders h1 as `clamp(32px, 4vw, 40px)` |

**Nothing under 14px on a glass surface** — the runtime sheet in
`glass/glass-theme.css` forces eyebrows and fine print to 14 (owner ruling
2026-09-03); the scale starts at `FS.body` (14) — `FS.micro` / `FS.caption` are gone
(the PDF twin keeps its own 8/9 print sizes).
`check-portal-brand.js` refuses every literal under 14 and the retired tokens.
Weights snap to `FW` {400, 500, 600, 700}; `FW.heavy` (800) is gone and 850
never appears (the gate refuses weights over 700, ternaries included).
Line heights snap to `LH` {1, 1.1, 1.2, 1.35, 1.5}: solid for
buttons/badges, display for h1, heading for h2–h4, snug for dense meta, body
for prose.

Section labels use `DOC_EYEBROW` (14px/600/1.2/`var(--text-muted)`), authored as
`<div data-gt="eyebrow" style={DOC_EYEBROW}>`. Glass pages show them as normal
words, not capitals (owner 2026-12-26); printed documents keep the capitals.

## Controls

Primary action = `BrandButton` (48px, r10, weight 600, sentence case — owner
2026-09-04; the marketing site's UPPERCASE rule does not apply on glass).
Gold accent actions (`data-glass-accent`) are 44px minimum; choice chips
(`data-glass="chip"`) are also 44px minimum with a 999 radius when they are
pills (the 2026-09-11 C3 ruling supersedes the former 40px chip minimum).
Short answer choices never scroll sideways (owner 2026-12-26). They fill the
row (`flex: 1 1 auto`, centered, 6px gap) and wrap when they must, so every
answer, "None" and "Not sure" included, is in view. Leave a word out of the
buttons when the question already says it: "days per week" takes 0, 1, 2, 3+.
Dates, photos and cards may still swipe.
Inputs are 48px, r10, 16px text (no iOS zoom), placeholder 14px `#64748B`.
Every control shows the shared `:focus-visible` ring (2px accent, 2px
offset). Under `prefers-reduced-transparency` and `forced-colors` cards
render solid with a real border — the same fallback as no `backdrop-filter`.
Anything a customer turns on or off, and which saved card or bank account to
use, is the gold slider (`client/src/components/portal/GoldSwitch.jsx`), never
a box or a circle (owner 2026-12-30). A box they tick to agree to something (a
contract, a saved card, texts) stays a box.

## Glass tiers

Three and only three: `data-glass="card"` (outer card, blur 32, the
estimate's warm tint), `data-glass="soft"` (inner box, blur 18),
`data-glass="chip"` (pill / chip, blur 18). One scene for every customer
page — the quieter `pro` scene was retired 2026-09-03.

## Spacing scale

4px grid, from `SP`: **4, 8, 12, 16, 20, 24, 32, 48, 64**. All margins,
paddings, and gaps come from this set (48 = page-level vertical rhythm,
64 = bottom-of-page breathing room). Optical exceptions (tight badge
padding, hairline 1–3px offsets) are allowed but must be deliberate.

## Layout

- **Page column** (audit G-01, DECISIONS 2026-09-11 "R2a: one customer page
  column"): every customer page wraps its content in
  `<CustomerColumn>` (`components/brand/CustomerColumn.jsx`) — never author a
  column wrapper by hand. One 16px phone gutter at every viewport, 28px top
  clearance, 56px bottom clearance (`PAGE_GUTTER` / `PAGE_TOP` / `PAGE_BOTTOM`
  in `theme-doc.js`), and two named widths: `column="document"` (the
  default) caps at **760px** (`DOC_COLUMN_MAX`; owner ruling PR #2527 —
  "pay's cap is the standard") for estimates, reports, receipts, invoices,
  notices and contracts; `column="flow"` caps at **640px**
  (`FLOW_COLUMN_MAX`) for the short transactional flows — appointment,
  track, reschedule/re-service, secure, rate. The portal app-shell gutter
  (10px) is an open owner decision and stays excluded; onboarding's step
  grid is deferred to R4.
- Radii from `RADIUS`: tag 6, input 8, button 10, card 12, modal 16,
  pill 999. The glass sheet renders cards 12, controls 10, pills 999. The pay family's shipped 8px card idiom is expressed as
  `RADIUS.input` — do not re-round it.
- Shadows from `SHADOW` (card / modal / focusRing). Transitions via
  `docTransition('background', 'color', …)` — 160ms ease, explicit
  properties, never `all`.

## Color roles

`DOC.*` roles are CSS-var references **on purpose**: canonical navy
`#04395E` everywhere — print, PDF, non-glass and glass renders alike
(owner rulings 2026-07-05 and 2026-07-12). `#1B2C5B` is reserved for
marketing-mirror surfaces, not customer docs. Authored PDF renderers use the
shared `pdf-tokens.js` and `field-pdf.js` palette and document helpers.
`DOC.navyLiteral` (#04395E)
pins chrome that must not shift (e.g. DocumentActionBar fills). Semantic roles: `danger`,
`success` (+ `successBg/successBorder`), `soft/softBorder` washes,
`border/borderStrong`, `page` (#FAF8F3 warm).

Deliberate palette forks (do not "fix"):

- **Estimate surface** keeps `components/estimate/tokens.js` (gold `#F0A500`,
  alert red `#C8312F`, the W borders, PRICE_FONT clamp) and consumes only
  scale tokens from theme-doc. The marketing red `#C8102E` must never appear
  on the estimate surface.
- **Report status-badge palette** (~40 hexes) and status washes on the pay
  family are semantic sets, not drift.
- **GoogleProfilesCard** Roboto and Stripe iframe font stacks stay literal.

## Product pictures (owner 2026-12-30)

A product picture on a customer page is one of our own, cut out, so the page's or card's color shows behind it.
Never a white box ([decision](decisions/2026-12-30-no-white-box-behind-a-product.md)).

## Primitives

- `docButton('primary'|'chip')` — THE document button (border-box,
  minHeight 48; canonical values shipped in `DocumentActionBar`, PR #2532).
  Estimate CTAs are a different anatomy (16px vertical padding) and stay
  local by design.
- `docInput()` — contract signing fields are the reference (48px, 16px text).
- `docCard()` — white surface, `DOC.border`, radius 12, `SHADOW.card`.
- `docHeading(1–4)` — mirrors what the glass theme forces at runtime.

## Cache invalidation rule

`ReportViewPage` renders to stored PDFs via puppeteer: any styling change to
the report surface must bump `SERVICE_REPORT_PDF_STORAGE_VERSION`
(`server/services/service-report/pdf-storage.js`) or customers keep getting
stale cached PDFs (pattern established in PR #2378).
