# Admin UI consistency contract

**Current standard • December 26, 2026**

Use this guide for every new, refreshed or audited staff admin page, including its dialogs, sheets and drawers. It governs layout and appearance when older design notes, acceptance records or the original redesign spec disagree. Update the relevant section here when a shared pattern changes. Record the reason as a new file in [the decisions folder](decisions/README.md).

Migrate one page or shared component at a time. Leave the surrounding style intact during unrelated fixes. Customer-facing pages keep their own design. Preserve Customers status colors and Autopilot green.

## Phone-first standard

**Anti-slop rules.** The next three are what the owner calls the anti-slop rules.

**No explanatory text.** (owner 2026-12-24) Never put a sentence, subtitle, caption or list of examples under or beside a title, button, switch, row or option. If a label needs explaining, rename the label. The only sentences allowed are errors, warnings, safety information, money owed and confirmation steps, plus one sentence per switch in Settings, Advanced, Features ([why](decisions/2026-12-26-switch-names-and-sentences.md)). Before showing a screen, delete every other sentence. Never say how something got there, such as "Paired from tip", or show a web address under a name. A picked item comes off with an × in its corner, never a Remove button under it. ([Decision](decisions/2026-12-24-no-explanatory-text.md), [more](decisions/2026-12-24-picked-items-say-less.md).)

**Fewer clicks.** (owner 2026-12-24) Get the technician and the office where they need to be in as few clicks as possible. This is about clicks to get somewhere (owner 2026-12-28, [decision](decisions/2026-12-28-fewer-clicks-means-getting-there.md)): a link opens the item itself, not a list or a page on the way to it; one step leads to the next; closing something returns people to where they were. Drop-downs and closed sections are not what it means: leave the ones a screen has. The usual answer is already filled in when the screen opens, ready to change, never behind a button that fills it in (owner 2026-12-26, [decision](decisions/2026-12-26-the-usual-mix-is-already-there.md)). If you find one on a screen you are changing, fix it. Clicks that stay: opening a record, switching sections, filters, loading more of a long list, opening a problem's products on a visit (owner 2026-12-26, [decision](decisions/2026-12-26-problems-open-with-a-tap.md)), and confirming something that contacts a customer, moves money or deletes. Before showing a screen, count the clicks for its main job. A change never adds one. ([Decision](decisions/2026-12-24-fewer-clicks.md).)

**No clutter.** (owner 2026-12-26) Show no row of zeros: leave counts out until there is something to count. Keep the status dots (owner 2026-12-26): a tag is a dot and a word. Put no box around plain words; a problem is red words. Say a failure once, in one red line with Retry, never "Unavailable" under every number. Name a problem the way staff say it: "Lakewood Ranch is not signed in to Google", never "No GBP credentials for location: bradenton". Shorter words must still be true: check what the code does before you shorten a warning. Keep zeros that answer a question someone asked, such as $0.00 owed, and never show a failed or missing number as zero. ([Decision](decisions/2026-12-26-no-clutter.md), [dots stay](decisions/2026-12-26-status-dots-stay.md).)

These three come before every rule below.

1. **Start on the phone.** Check 390 × 844 in light and dark, then 1440px desktop. Use 44px minimum phone targets. Keep essential controls clear of the bottom 140px covered by browser and tab bars. Allow scrolling inside a row without moving the whole page sideways.
2. **Use one action style.** Use yellow `Button variant="primary"` with navy text. Several actions can appear together. Use the shortest clear label, one word when it is enough: Call, Text, Done, Reply, Book (owner 2026-12-22). "Load more", "Show more" and "Show all" are Load, and [the approved list](decisions/2026-12-23-one-word-buttons-and-a-thumbs-up-like.md) says when a longer label stays (owner 2026-12-23). The like on a customer's text is a thumbs-up icon (owner 2026-12-23). A button that makes something is a plus and one word: + Lead, + Estimate (owner 2026-12-25). Buttons people see together are the same size, in one row or one above another down a list: as wide as the longest label needs, never narrower than 88px (owner 2026-12-30, [decision](decisions/2026-12-30-buttons-seen-together-are-one-size.md)). Keep labels readable on hover and press. Use `ghost` for Back and Cancel. What closes a pop-up or an open box is an X, `CloseButton` or `DialogHeader onClose`, at the right of the title, never the word Close (owner 2026-12-26, `check:domain-rules` blocks it, [decision](decisions/2026-12-26-close-is-an-x.md)). For destructive actions, use a quiet trigger (the customer profile's Cancel signup, Cancel plan and card Remove are [yellow buttons](decisions/2026-12-23-customer-billing-cancel-buttons.md), owner 2026-12-23) and await `useConfirmDialog` with a yellow button naming the action. Omit red and white fills, `secondary`, `danger` and browser popups. Two exceptions (owner 2026-12-25, [decision](decisions/2026-12-25-one-yellow-button-per-row.md)): a list row that repeats several actions keeps its main one yellow and gives the rest `variant="row"` ([more lists](decisions/2026-12-27-one-yellow-button-on-more-rows.md), owner 2026-12-27), and the side menu's Search and Codes look like its other rows. Blue identifies navigation, selection and disclosure.
3. **Put creation above the sections.** Show one full-width create action for the active phone view. Two actions share the available width equally with an 8px gap. A lone way out can share the title row. See [header placement](#header-placement).
4. **Give three or more actions one swipe row.** Keep action labels on one line and all actions directly reachable. An open invoice is the one exception: it shows its next step, Payment, More and Add files ([decision](decisions/2026-12-28-nine-fewer-trips-and-add-files.md)). Keep payment methods, safety choices and answer sets fully visible in grids. See [sliders](#sliders).
5. **Show one page title.** Remove the duplicate blue heading, introductory paragraphs and redundant clock or date. Keep field labels, amounts, deadlines, safety instructions, warnings and errors.
6. **Show the Waves face and a gray "Search" in every empty search box.** Use `SearchInput`, which draws both, tapped or not (owner 2026-12-27, [decision](decisions/2026-12-27-every-search-says-search.md)). Add no visible label or placeholder of your own. Keep an accessible name, specific when there are multiple searches. Two exceptions (owner 2026-12-24): on the completion sheets a bar says its section's title at rest, in place of a title row (`ProductsHead`, `TapBar`; [decision](decisions/2026-12-24-completion-sheets-fewer-words-fewer-taps.md)), and the Messages texts search says "Search texts" ([decision](decisions/2026-12-24-messages-no-refresh-button.md)). The Schedule search also shows its mic before it is tapped ([decision](decisions/2026-12-24-schedule-search-is-always-there.md)). A Waves AI bar is not a search box: it says its name and shows its mic before it is tapped ([decision](decisions/2026-12-26-waves-ai-mic-before-the-tap.md)). See [search and dictation](#search-and-dictation).
7. **Use search or filters, never two sets of controls.** Search is the one control: it understands periods, measures and states typed as words, such as "tokens 30 days" (owner 2026-12-24, [decision](decisions/2026-12-24-search-replaces-filters.md)). Remove period buttons, status chips and the Filters button once search is proven to find the same records. Until then, put every filter, period included, behind one Filters button beside search, with no row of choices outside it. A section's Dashboard tab is the one exception: the time for all its charts is a light-blue dropdown beside search (`waves-ice-select`, owner 2026-12-25, [decision](decisions/2026-12-25-quotes-charts-on-their-own-tab.md)). Show work queues as sections. Keep a useful sort order and preserve typed queries.
8. **Use shared typography and spacing.** Follow [Typography](#typography) and [Page geometry and spacing](#page-geometry-and-spacing). Use the shared Waves theme and 14px card corners.
9. **Show sections directly.** Use one text-only swipe row per level. Name each section and tab in one word, with no exceptions (owner 2026-12-22, made firm 2026-12-25). Add the smaller second row only for genuine subsections of the selected section. Preserve deep links, keyboard access and the current selection.
10. **Prove a control is unused before retiring it.** Check callers, routes, history and available usage evidence. Preserve data.
11. **Verify the workflow.** Trace every changed action through its handler, route, service, storage and response where applicable. Exercise the result with synthetic data, including secondary screens and errors.
12. **Fill in what is known.** Prefer safe defaults, prefilled values and direct actions. Keep permissions, confirmations and existing safeguards.
13. **Look at the other sections first.** Before designing, mocking up or building a screen, open at least two finished admin sections and the catalog at `/admin/_design-system`. Reuse their header, sections, buttons, rows, search and icons. Add no icon, pill, chip, menu, color or control that no other section has. Where the portal uses words for an action, use words. If nothing existing fits, show the owner the new piece beside the closest existing one and get a yes first, then add it as a shared part. This covers mockups: build them from the real components, never lookalikes. Name the sections you matched in the PR body.
14. **Make every row readable at a glance.** Lead with the name, then the one fact that decides what to do next. Show at most three facts; put the rest in the record that opens on a tap. Show a status only when it needs attention: leave out "active" and "good", name "service due" or "lost". The Customer 360 tier and stage badges are the one exception. Keep the same fact in the same place on every row.
15. **Show each fact once.** Leave out what the page title, section name, row name or badge already says. Do not repeat a section's name in the row of tabs under it.
16. **Use one word for one thing on every screen.** Use the words staff say. Never show a database field name, such as "Tank capacity gal".
17. **Drop counts, times and labels nobody acts on.** Keep amounts, deadlines, safety text and anything a decision needs. Do not move needed text into a hover tooltip, because phones have no hover.
18. **Use the fewest lines and boxes.** Do not put a card inside a card. Add no colored card edge or bullet dot that carries no meaning.
19. **Show the meaning, never the stored data.** Write each setting the way staff say it. Give every number its unit: $169, 1,500 sq ft, 8 visits. Write a range and its result on one line, such as "Under 1,500 sq ft: $169", "1,500 to 2,500 sq ft: $199", "Over 2,500 sq ft: $249". Check the code for where a range starts and stops. Never build labels from field names, or print a bare dash for "no limit".
20. **One question per block.** Title a block with the question it answers, such as "German roach, first visit". Nest one level at most. Show every block open. Split a screen that is too long into sections (rule 9), never into closed blocks; the one closed block is Advanced on a form (rule 29). Keep text or JSON editing out of the everyday view.
21. **Take the five-second test.** Before pushing, look at the 390px screenshot for five seconds. You must be able to say what the screen is, what needs doing and where to tap. If not, remove or regroup until you can. Put the answers in the PR body.
22. **Leave out the obvious.** Say less, never more (owner 2026-12-23). When a section has nothing in it, show its title and its button only, or leave the section out. Do not write "none yet", "not linked", "no history" or "no additional". Say a state once: never "Not set" beside "Unset". Leave out a status that is the normal case, such as "Active" on a customer or "Paid" on a payment. Always keep errors, failed loads, warnings, safety answers (such as "Chemical sensitivity: No") and money owed. A search with no matches still says so.
23. **Use the icon people already know, the same one everywhere.** (owner 2026-12-23) A phone number gets the green phone, an email the Gmail mark, an address the Google Maps pin, a card its brand logo. Give each one shared part in `brandMarks.jsx`; never draw a second version on a screen. If its shared part does not exist yet, add it there. Keep the number, email or address readable beside its icon. An icon that stands alone needs an accessible name. A WaveGuard tier is a symbol, not words; use the owner-approved one only. A box for typing notes is the "About this home" bar: Waves face, plus for photos, microphone (`AskBarTools`). Icons never replace words on action buttons, except the thumbs-up like (rule 2). A new symbol still needs the owner's yes (rule 13).
24. **Show data as a chart, McKinsey style.** (owner 2026-12-23, named 2026-12-28, [decision](decisions/2026-12-28-mckinsey-style-charts-everywhere.md)) The point goes on top in one full sentence, then the chart that proves it. Open every chart with a short headline that says what it shows, never a big number on its own (owner 2026-12-24, [decision](decisions/2026-12-24-charts-open-with-a-headline.md)). The headline is the point the chart makes, never a label or a bare total ([decision](decisions/2026-12-26-chart-headlines-say-the-point.md)). Every chart has a fixed rule that writes it; on the Dashboard's first screen a model writes a better one each morning, shown only while the numbers it was written from stand ([decision](decisions/2026-12-28-a-model-writes-the-dashboard-headlines.md)). In a section's Dashboard tab the headline stands alone, with no card title, gray line or note on how the chart is drawn (owner 2026-12-25, [decision](decisions/2026-12-25-quotes-charts-on-their-own-tab.md)); elsewhere one gray line says what the chart is. Put a section's charts in a tab named Dashboard, one card each. Draw every funnel, trend, comparison and share of a total as a chart, never as a row of bare numbers. Pick the chart from the question the data answers, never one kind for everything (owner 2026-12-23): bars for a funnel or a ranking, a line for change over time, one split bar for the parts of a whole, and a ring or bar against its target for a goal. Use the Waves blues for data and keep red for what failed. A chart may draw itself once when it scrolls into view (`animate` on `ChartCard`). When one subject has two or more charts, put them in one `SliderCard`: a headline, one gray line and rounded bars, swiped or picked by tab, each drawn as it comes into view ([decision](decisions/2026-12-24-rounded-slider-cards.md)). Never put an alert or a failed payment behind a swipe. Reuse the Dashboard's charts (`BarRow` and the others in `chartPrimitives.jsx` and `charts.jsx`). Keep the number beside its bar or point, because phones have no hover. A single figure with nothing to compare it with, a price, and a table of records people look up stay as they are. Move an existing screen to charts when it is next worked on. For a report, use `Exhibit` (`exhibits.jsx`): the headline (red for a failure) and gray line from the rules in `lib/chartHeadlines.js`, then `BarRows` to compare things or `SmoothLine` for days, weeks or months, never a row of time bars (owner 2026-12-24, [decision](decisions/2026-12-24-one-line-for-time.md)). In a `SliderCard`, months and weeks go in `line`, and dots mark a month still running, with no note about them ([decision](decisions/2026-12-24-dashboard-months-are-a-line.md)). On a phone, put charts that belong together in `ChartSlides` so people swipe between them (owner 2026-12-24); it sets them side by side on a computer. See [charts](decisions/2026-12-23-show-data-as-charts.md) and [report charts](decisions/2026-12-24-rounded-report-charts.md).
25. **On a checklist, tap only what is wrong.** (owner 2026-12-27, [decision](decisions/2026-12-27-tap-only-what-is-wrong.md)) Show every item in one list, each with its answers in sight and the usual one already picked, such as Here, Missing and Damaged. A note box shows only under an answer that reports a problem. Never put answers in a slider: a slider is for looking through things, such as photos or stops. Never add a button that answers every item at once. Ask one question at a time, with Next, only in a long form whose steps depend on each other. An existing safety or compliance question that starts blank stays blank.
26. **Every service uses the same Complete service sheet.** (owner 2026-12-27, [decision](decisions/2026-12-27-one-complete-service-sheet.md)) Pest, mosquito, lawn, tree and shrub, termite, rodent and every re-service share the header, the Customer row, the product and photo sliders and the yellow buttons. A change to one ships for all of them in the same pull request.
27. **Show the picture of every product.** (owner 2026-12-27) Wherever a staff screen lists or offers a product, its picture stands beside the name: use `ProductPhotoById`, which stays empty when there is none. A mix shows the picture of each product in it. A product joins the catalog with its picture (`server/assets/product-thumbs`, and `product-pictures-large`), checked by eye against the product.
28. **Open at once and hold still.** (owner 2026-12-28, [decision](decisions/2026-12-28-screens-open-at-once.md)) The page frame and buttons appear immediately. A screen already opened shows its last copy first, from memory. Nothing on screen moves when more data arrives. A screen opens with at most 3 requests, all sent together, and never the same one twice. Each request uses at most 25 database lookups and usually answers within 0.3 seconds. Money and customer-message buttons stay locked until the data is fresh. Never add `if (loading) return <Loading />` to a screen (`loading-screen-ratchet.test.js` blocks it): keep the frame and give the loading part the size of what replaces it. Every build also follows [the speed rules](../speed-rules.md).
29. **Build every form the same way.** (owner 2026-12-30, [decision](decisions/2026-12-30-every-form-is-built-the-same-way.md)) A setting that is on or off is a `SwitchRow`: words on the left, switch on the right. Staff forms have no checkboxes and no radio circles (owner 2026-12-30): "It should all be the slider". `npm run check:domain-rules` refuses a new one. Picking several is a switch each. Picking one from a short list is a switch each too, and turning one on turns the others off. "I reviewed this" is a switch that starts off. Put the everyday boxes first and short boxes two to a row, on a phone too (`FormGrid`). Show a box only when it applies: a promo code under Promo code, a certificate number under Tax-exempt. A box with a saved value always shows. Rarely used settings go last, closed, under `AdvancedFields`; it starts open when one of them limits how the saved record works (Services starts closed, owner 2026-12-30), and opens by itself when one of them would stop the save. Never put a required box, an error, safety, money owed or a customer warning there. Changing the look never changes what Save sends. Technician screens use the larger `FieldSwitch`, where only the switch responds, and completion sheets keep rules 25 and 26; customer pages keep their own guide.
30. **No white box behind a product.** (owner 2026-12-30, [decision](decisions/2026-12-30-no-white-box-behind-a-product.md)) A product or machine picture takes the color of the page, card or picked row it sits on, in light and dark. Show it with `ProductPhoto`, with no background of your own. A new picture in `server/assets/product-thumbs` has its background cut out first (`server/tests/product-thumbs.test.js`).
31. **Tools that do the same job share one row that swipes.** (owner 2026-12-30, [decision](decisions/2026-12-30-either-tool-shares-a-slider.md)) When a technician can bring either of two or more tools, such as the flashlight or the Milwaukee light, show them as slides in one row, never as separate rows that read as "bring all of these". Its title says "use either", and "1 of 2" says there is another. Use `EitherRow`. Two tools that are both needed, or that are picked by the amount or the place, stay separate rows.

## Header placement

Use `AdminCommandHeader`. When the phone shell already shows the same title, preserve the accessible heading and hide the visual duplicate. Keep distinct record names and dialog titles. Preserve the desktop heading.

Place the active create action before navigation, then show sections, search and results. For a tab-owned action, use `AdminMobileActionSlot` with `AdminMobileAction` or the existing `MobileActionScope` and `MobileCreateAction`. Keep permissions, disabled state, handlers and dialog state with the owning tab. Switching tabs must remove any stale action. Keep just one entry point for that action on the phone. Examples include Add Appointment in Schedule and New Assessment on the Field tab.

## Sliders

| Row | When it fits on a phone | When it overflows |
| --- | --- | --- |
| Main sections | Spread 16px text across the width. Underline the current section in blue at 3px. | Scroll horizontally within the row. Keep the labels at 16px. |
| Subsections | Center plain 14px text. Underline the current subsection at 2px. Keep the background clear. | Scroll this row independently. Keep both ends reachable. |
| Three or more actions | Keep the buttons together on one line. Use yellow for actions and quiet text for exits or destructive triggers. A row that fits is a plain row with no slider. | Swipe to the remaining buttons. Keep labels intact. Never let the buttons wrap or stack onto a second row, on a desktop too. |

- Supply `sections` and, when needed, `secondarySections` to `AdminCommandHeader`. Use words only in both rows. Omit icons, the section picker, More menus and hidden overflow sections. On phones keep selected tabs free of a filled box in both themes. On desktop every section row uses the Taxes look: one white card, 14px words, blue current text with a 3px blue underline, and the 14px subrow inside the same card. Do not use a tinted tray or a filled box.
- **Swipe a page to open the one beside it.** On a phone, wrap the pages of one section in `PageSwipe`, in the order of its tabs (owner 2026-12-24, [decision](decisions/2026-12-24-swipe-between-schedule-pages.md)). On Schedule, Messages, Customers, the customer record, Invoices and Dashboard so far (owner 2026-12-26, [tabs](decisions/2026-12-26-swipe-between-more-tabs.md), [record](decisions/2026-12-26-swipe-in-the-customer-record.md)). On a page whose tabs come from `AdminCommandHeader` or `MoneySectionNav`, put `swipe` on the header instead, as a direct child of the page (owner 2026-12-26, [other sections](decisions/2026-12-26-swipe-on-the-other-sections.md), [office pages](decisions/2026-12-26-swipe-on-the-office-pages.md)). It goes through the second row first, and does nothing while something entered is still in a field. Put `data-swipe-free` on a filter, which is not work, and `swipeHold` on an open form the app may fill in itself, such as an AI reply, and on work with no field, such as photos. Inside a `PageSwipe`, `swipe` on the header adds only its second row. The tabs still take taps. Make `PageSwipe` the outermost element and as tall as the screen allows, so a swipe under a short list counts. A page that fills the screen, such as an open customer record, needs `h-full` on it, or the record stops scrolling inside itself. Put `data-own-swipe` on a part with a sideways swipe of its own, such as a map, and `data-swipe-still` on controls that stay put with the tabs. In a record, make the part under the tabs the `PageSwipe`, so the name and tabs stay. Spread `swipeHold` on a form that a tab change would empty. `useSwipeRow` adds a page's second row, or holds the page while a record is open or a choice is not saved.
- **Swipe a list row left to remove it.** Swiping shows a yellow Remove; a tap removes the row and leaves Undo in its place (owner 2026-12-24, [decision](decisions/2026-12-24-say-the-estimate.md)). Only on the quick estimate so far. The opened row must hold the same Remove, so a mouse and a keyboard can do it too.
- **Swipe a conversation left for Call and Book.** On the Messages list on a phone, a swipe shows Call, and Book when the texts belong to one known customer (owner 2026-12-26, [decision](decisions/2026-12-26-swipe-a-conversation.md)). A tap on the open row closes it. The opened conversation holds the same buttons. A desktop has no swipe.
- **Three or more number boxes are one line that swipes.** On a phone the third box is cut off at the edge, so people see there is more. `MoneySummaryGrid` does it. List a box that can turn red first, so a warning is never behind the swipe (owner 2026-12-30, [decision](decisions/2026-12-30-number-boxes-slide.md)).
- **A row that slides fades at the edge.** On a phone, tabs, buttons, boxes and chart cards go pale at the side that has more, in the office and technician views. A row that fits has no fade. The shared rows do it themselves; give any other sliding row `u-edge-fade`. Tables, and charts that fill the row one at a time, have none (owner 2026-12-30, [decision](decisions/2026-12-30-sliding-rows-fade.md)).
- **Center a row that fits.** On a phone, center any row of filter boxes or buttons that fits the screen (owner 2026-12-23). If it overflows, start at the left edge and swipe. `u-scroll-strip` and `u-mobile-slider` do this, so add no alignment class or side margin of your own.
- Give each row an accessible name. Mark its current section with `aria-current="page"`. Reveal the selection on direct load, change and resize without scrolling the document. Allow manual scrolling to other options. Preserve existing query parameters and back/forward behavior.
- Use `ActionSlider` for record actions or `u-mobile-slider` for a custom phone action row. Use `u-scroll-strip` for horizontal scrolling at all widths. Never hide actions behind a Tools dropdown. Keep the existing record-level `Tabs` keyboard behavior.

## Search and dictation

- Use the shared search control for lists and pickers. On a legacy inline-style screen use `InlineSearchInput`, which draws the Waves face and the same gray "Search", with an accessible name. Keep meaningful disabled or loading feedback. Preserve the user's input while opening, closing or clearing filters.
- Make search understand the words staff type for a period, a measure or a state. Show the period in use beside the numbers it covers. When nothing is typed, use one sensible default period.
- Use `MobileListFilters` only for criteria search cannot cover yet, and put all of them in it, period included. Expose the expanded state and active count. Clear filters without clearing search or changing sort. Omit the trigger when sections and search cover every criterion. Keep the list's existing query scope and paging.
- The shared mic goes only where people would talk: search bars, large text boxes, street addresses, and one-line boxes that ask for a message, note, reason, description or question. Dates, times, dropdowns, names, titles and codes have none (owner 2026-12-24, [decision](decisions/2026-12-24-the-mic-is-only-where-people-talk.md)).
- Start a date or time box at the answer we already have, and leave it blank when we do not know ([decision](decisions/2026-12-24-dates-and-times-start-filled-in.md)).
- Use `DictationButton` or the existing `button.ui-mic` with `MicGlyph` for staff talk-to-text. Use a yellow button with a navy mic in both themes and light blue while recording. Keep the accessible name and recording state. Keep compact in-field controls clear of typed text. Put a box's own mic and AI button inside it with `BoxWithTools`. Never pin a mic to the window and move it from a scroll listener; place it with `lib/rideWithBox.js` so it scrolls with its box (owner 2026-12-22).
- **The mic always sits inside its box, at the right end, never beside or above it (owner 2026-12-24, [decision](decisions/2026-12-24-the-mic-sits-inside-its-box.md)).** Use `AskBarTools` in a search or note bar, and `BoxWithTools` in a larger text box. `dictation-own-mic-guard.test.js` fails a new screen that puts it outside.

## Explicitly promoted admin scopes

The following scopes use the full shared admin component foundation rather than the older redesign spec's token-only treatment. These entries are additive to previously accepted migrations; they are not an exhaustive route inventory:

- `/admin/service-library`: one searchable catalog list and one service form at every width, Mixing (Calculator, Safety and Cards), and Discounts.
- `/admin/agents`: Waiting and Checking (the owner's login only), Overview, Runs and Models, plus the direct-link tabs Drafts, Shadow (including voice profiles, sealed exams and pathology review) and Dispatch.
- `/admin/referrals`: Overview, Queue, Promoters, Payouts and Settings, with the Submit, Enroll and Convert dialogs.
- `/admin/lawn-assessments?tab=field`: the assessment hub's field panel, photo/scoring review and turf-profile editor.

These promotions cover presentation and component structure only. Existing data, fields, requests, actions, permissions and approval boundaries remain authoritative. They do not promote any customer-facing report or shared tech-app component. Blog and Reports retain their existing scope until explicitly decided separately.

## Safety rules

1. Keep information-architecture, visual, content, and endpoint changes in separate pull requests. One exception: a phone-first standard pass on one section (rules 2 to 9 and 14 to 20 above) is a single change and ships as one pull request, including the words and facts those rules remove from the screen. Endpoint, data and behavior changes still ship separately.
2. A visual migration must preserve data, requests, actions, permissions, URL state, and responsive behavior.
3. Do not mix the Tier-1 component system with a page-local `D` palette in the same file.
4. Do not replace legacy inline styles globally. Move a page only when that page is the declared scope.
5. Keep old URLs as redirects until internal links, alerts, bookmarks, and usage telemetry confirm they can be retired.
6. Shared-shell changes require desktop and mobile verification before page-level migration continues.

## Typography

- **Admin family:** `Roboto, system-ui, sans-serif`.
- **Weights:** Use 400 for body copy, 500 for labels and 600 or 700 for emphasis where the shared component calls for it.
- **Page title:** 22px / 1.3 / 500; 18px under 768px (`#4714`, 2026-09-24, `client/src/styles/ui-workspace.css`).
- **Section title:** 18px / 1.35 / 500.
- **Card title:** 14px / 1.4 / 500.
- **Record identity:** `ui-record-title`: 29px / 1.25 / 500 on desktop, 23px on phones. This is the Customer workspace's large identity treatment; ordinary page titles remain 22px (18px under 768px).
- **Body:** `text-ui-body`, 14px / 1.55 / 400 minimum. Use 16px for longer operational copy.
- **Caption:** `text-ui-caption`, 14px / 1.55 / 400. Compact density does not reduce the readable-text floor.
- **Form label:** `Field` / `ui-label`, 14px / 1.55 / 500; input, select, and textarea text is 16px.
- **Buttons, table headers, overlines, and status chips:** sentence case, 14px / 500, normal tracking. Do not apply uppercase utilities and reverse them with page CSS.
- **Dates of new records:** a date for something that has usually just happened starts on today, Eastern (`etDateString()`), not the day the page was opened (owner 2026-12-24, [decision](decisions/2026-12-24-dates-start-on-today.md)). Leave blank a date where blank means "not yet", a future date, an expiration, a birthday, proof of a signed permission, and any date on a saved record.
- **Numbers:** use tabular numerals (`u-nums`) for money, counts, dates, durations, and table metrics.
- Do not introduce a page-specific font stack. Code, IDs, and numeric values remain Roboto on the admin surface so the shell does not visibly switch families.

The admin font is scoped by `.admin-shell-v2` in `client/src/index.css`. Do not add another global font override.

Unconverted Tier-1 pages retain the earlier scale. Reserve the `legacy` fallback and old numeric type utilities for those existing callers. Use semantic `text-ui-*` utilities on migrated content, including content reused inside portals.

## Page geometry and spacing

The shell owns page-edge spacing. A page must not add a second full-page padding layer.

- **Desktop shell padding:** 28px left/right and 24px top/bottom.
- **Mobile shell padding:** 16px left/right; shell safe-area padding owns the top and bottom clearances.
- **Default page width:** `max-w-[1300px] mx-auto`.
- **Wide data page:** up to `max-w-[1500px] mx-auto` when a table or board materially needs the space.
- **Focused form or article:** 720px maximum content column.
- **Record workspace:** may occupy the shell's full content width, with one directory return action, identity/actions, section navigation, and a scrolling record body. Keep customer-specific section order and field layout local.
- **Spacing grid:** 4px base. Prefer 4, 8, 12, 16, 20, 24, 32, 40, and 48px.
- **Header-to-content:** 20px (`mb-5`).
- **Section rhythm:** 20–24px.
- **Default grid gap:** 12px; use 8–10px only for compact data controls.
- **Card body:** 16px. Card header/footer: 12px vertical and 16px horizontal.
- **Inline icon/text gap:** 6–8px.

Avoid negative margins and page-specific viewport-width calculations unless the page is an intentional map, calendar, or dispatch-board archetype.

## Surfaces, borders, radius, and color

- Use `components/ui` inside `UiSurface` with `comfortable` density by default. Use `touch` for field work. The catalog at `/admin/_design-system` shows the primitives.
- Apply `admin-waves.css` and `admin-dark.css` through the shared shell. Use semantic `--surface-*`, `--border-*`, `--text-*` and `--waves-*` variables, including in overlays. Theme custom portals explicitly. Tailwind `darkMode: false` disables `dark:` utilities. Use `data-admin-theme="dark"`.
- Use Waves blues for navigation, selection and progress. Use gold (`--waves-gold`, #FFD700) with navy (`--waves-gold-ink`, #04395E) for actions. Reserve alert red for warnings, errors and status. On a card, a warning is red words on the plain background, never a yellow or amber one: yellow is for buttons (owner 2026-12-24). Use `currentColor` or theme variables in SVGs.
- Use 14px corners on shared cards and panels. The Tailwind corner classes already give 10px to controls and 14px to cards here ([decision](decisions/2026-12-27-one-corner-scale-for-admin.md)); a mark under 24px, such as a tick or chart key, sets its own. Let each shared control own its radius and focus ring. Avoid page-specific overrides, hardcoded light backgrounds and decorative borders or shadows.
- Keep Customers health, tier and stage indicators, Autopilot green, Schedule route colors and the Messages unread badge.

## Visual polish

These add to the phone-first standard. If one seems to conflict with it, the standard wins.

1. **Let one thing stand out.** Make the name, amount or status that decides the next step the strongest text on the screen. Quiet the rest with weight and color before reaching for another size. Two weights and three text sizes are usually enough.
2. **Use space to group.** Keep 4 to 8px inside a group, 12 to 16px between items and 20 to 24px between sections. Try more space before adding a line or a box.
3. **Line things up.** Keep one left edge down the page. In tables with aligned columns, right-align money and quantities with their headings (`align="right"` on `TH` and `TD`).
4. **Keep most of the screen neutral.** Use color only for the meanings under [Surfaces](#surfaces-borders-radius-and-color). If everything is colored, nothing stands out.
5. **Check contrast in both themes.** Text needs 4.5:1. Large text and icons that carry meaning need 3:1. Use `--text-secondary` for supporting text on the page background, because `--text-tertiary` reaches only 4.4:1 there in light mode. Never use bright blue `#009CDE` for text on white (3.1:1); use `--waves-ocean`.
6. **Keep the page still.** Give a loading placeholder the size of what replaces it. Nothing that arrives late may move a button someone is about to tap.
7. **Answer every tap.** Show the press at once and progress while waiting. Then show the result beside the action. An error says what went wrong and what to do next.
8. **Move only to explain a change.** Use 120 to 200ms on color, opacity or transform. A chart drawing itself once may take 700ms, with its totals readable from the start. Loop only for progress or a live status, and stop for reduced motion.
9. **Wrap, never cut.** Let names and addresses wrap. Never cut off an amount, date or status. Shorten only a preview that opens in full.

## Shared component contract

Use the existing Tier-1 primitives instead of restyling local copies:

- Page command header and first-level sections: `AdminCommandHeader`.
- Use the workspace header and the [slider rules](#sliders) even when the page body still awaits migration. Select the framed variant only for an explicit legacy need.

- Surface density: `UiSurface`. Context carries the density through React portals; `Dialog` and `Sheet` also carry its CSS tokens on their portal roots. A custom portal must carry `data-ui-density={useUiDensity()}` on its root.
- Buttons: `Button`; navigation links with the same treatment use `buttonStyles` and keep their native `href` behavior. `ui-record-actions` wraps and spaces header/footer actions; `ui-action-menu` and `ui-menu-action` present existing disclosures without changing their interaction ownership.
- Inputs, selects, and textareas: existing form controls inside `Field` for a visible label and help/error associations. Search inputs are the exception: no visible label, and `SearchInput` supplies the only hint (phone-first standard, rule 6). An existing native-input owner such as address autocomplete may use `inputStyles`; it keeps its existing ref, events, and provider behavior.
- Cards: `Card`, `CardHeader`, `CardBody`, and `CardFooter`.
- Tables: `Table`, `THead`, `TBody`, `TR`, `TH`, and `TD`. `Table layout="records"` presents the same semantic rows with visible `TD data-label` captions at widths of 1100px and below. Use the default scrolling layout when columns must remain aligned; sorting, data, permissions, and row actions stay with the caller.
- Keep money, short dates, counts, and short status labels intact. Scrolling tables must retain readable column widths; do not use `overflow-wrap: anywhere` to force every column into the viewport. Long descriptions may wrap at word boundaries. Each nested table chooses its own scrolling or record layout.
- An overflowing table exposes a named, focusable scroll region with horizontal arrow-key access. Tables that fit their container do not add a scroll-region tab stop.
- List controls use `TableToolbar`, `TablePagination`, and `TableColumnPicker`. Keep search, filter, and sort values in the existing page controller; changing the query or page size returns to page 1. Filters and sort controls that remain after rule 7 of the phone-first standard use visible `Field` labels. Pagination shows the result range and total. Page number and Previous/Next actions appear only when there is more than one page, with the unavailable one disabled; the rows-per-page choice shows from 768px up.
- The [customer directory](customer-360-workspace-notes.md) uses one set of list controls for all links. Bid Desk still supports `?tableControls=0` for its legacy controls and `?tableControls=1` for the default controls.
- Column selection always retains record identity and row actions. Hidden columns must disappear from both headings and cells, including mobile records; expanded rows span the visible columns. Column choices apply within the current page session until a separate persistence workflow is adopted.
- A server-paged list uses server totals and sorting. A capped local list describes its results as loaded records and calls out the cap when reached; it must not imply that search or sorting covers records the API did not return.
- Record lists prioritize the record identity and next action on phones. Banking payouts use a compact amount/date/status summary; Bid Desk gives the project action the full record width. Supporting values remain labeled and expanded details retain their existing actions.
- Secondary in-page tabs: `Tabs`; record sections use `variant="section"` and `TabList scrollable`. Section tabs have 54px targets and reveal the active tab on keyboard selection and resize.
- Overlays: `Dialog` or `Sheet`.
- Feedback: `ActionFeedback` for status, errors, and safe retry. `Button loading` retains its accessible name and shows a small spinner beside the label while busy. The button and its label do not move. The caller must guard the action itself against duplicate invocation; a disabled button does not replace that guard.

| Density | Control minimum | Intended use |
| --- | --- | --- |
| `comfortable` (default) | 44px | New admin forms and workspace actions |
| `compact` (explicit exception) | 36px only at 1024px+ with no coarse pointer; 44px below that width or when any pointer is coarse | Dense desktop tools and tables; retain 14px text and 16px field text |
| `touch` | 48px at every width | Field work and deliberately larger primary interactions |

These are Waves usability targets. A touch-capable tablet keeps the larger minimum when a mouse or hardware keyboard is attached. Buttons and fields share the same density rule; the existing legacy `size` prop does not choose density. Global coarse-pointer protection must honor the explicit height token instead of forcing a 48px field back to 44px.

Component classes own presentation. Customer styles may position record sections, contacts, contracts, and domain indicators; they must not resize generic buttons/fields/tables or repair `.text-11`, `.u-label`, `.rounded-sm`, or `.grid` descendants.

## Content and visual hierarchy

Keep labels short, specific and in sentence case. Omit decorative icons, emojis, eyebrows, em dashes, pill clutter, decorative animation and summary cards without a useful action or decision. Use functional symbols such as search and dictation where specified. Where a screen lists a vendor or another outside brand, show its logo beside the name with `BrandLogo` or `BrandName` (owner 2026-12-22); this is identification, not decoration. Keep the name visible. Use synthetic examples without customer details. Keep visible focus, inline errors, loading feedback and action progress.

## Navigation and accessibility

- Desktop, mobile tabs, and mobile Menu navigation must derive from one registry.
- Every destination has one canonical ID, label, route, group, icon, role policy, and search keywords. Surface-specific overrides must be explicit.
- The [desktop sidebar](../admin-sidebar-navigation.md#desktop) keeps Daily open. Under Manage, use Money, Field, Growth and Company. Follow the [phone directory](../admin-sidebar-navigation.md#phone) for grouping outside the five tabs.
- Owner phones open on the last active `/admin/*` screen (4-hour TTL) or `/admin/schedule`, with five primary bottom tabs: Schedule, Messages, Quotes, Customers, and Menu (`/admin/more`, compact grouped list). Technician logins, and an admin in Field view, open on Schedule with Schedule, Messages, Customers, Inventory and Menu. Mobile `/admin/settings` opens directly rather than redirecting back to `/admin/more`.
- A destination cannot be removed from either surface until usage and replacement-route checks are documented. Retired URLs must redirect during their deprecation window.
- Active navigation uses both a visible state and `aria-current="page"`.
- Navigation landmarks require an accessible label; section labels use real headings.
- Menu buttons expose `aria-expanded` and `aria-controls`.
- Every interactive element has a visible keyboard focus state.
- Icon-only buttons require an accessible name; decorative icons use `aria-hidden`.
- Do not use color as the only indicator of active, failed, overdue, or successful state.
- Preserve 200% browser zoom, text resizing, reduced motion, and horizontal table access.
- Dialog titles register the ID they actually render, including custom IDs. An explicit `aria-label` remains authoritative; every `aria-labelledby` token must resolve.
- Dialog and Sheet own their internal and backdrop clicks. Portaled clicks must not activate a React ancestor. Nested overlays close only the top layer on Escape and restore focus to their opener.
- A Sheet, or a Dialog that fills the phone (any size but `sm`), keeps its last buttons above the bottom 140px on an upright phone. Its `DialogFooter` or `SheetFooter` carries the space, or its body when nothing follows the body. Do not add the space per dialog. A `size="sm"` confirmation stays a small centred card.
- An overlay trigger focuses itself before opening on click (`event.currentTarget.focus({ preventScroll: true })`), as shown in the catalog. WebKit does not always focus a clicked button; the focus hook otherwise remembers the previously active field instead of the opener. Nested overlays use an explicit higher `layer`.

## Saving and switching records

- **Prevent conflicting changes.** While a save is pending, block repeat submissions and conflicting actions on that record in both the controls and handlers. Show progress. Keep independent work available. On failure, keep the draft, show the error and allow retry.
- **Cancel stale questions.** Mount the shared confirmation with its owning editor. Close it when that editor, tab or record changes. For a question tied to a record version, pass that identity to [`useAdminDialogs`](../../client/src/hooks/useAdminDialogs.js). Its `ask` ignores an answer for a replaced subject. Treat dismissal and stale answers as cancellation. Only an explicit valid answer can start the operation.
- **Keep selection in the URL.** Read `customerId` on `/admin/customers` and `projectId` on `/admin/projects` on initial load, refresh and Back/Forward. Change only the relevant parameters. When selection clears, close the detail and retain the list context. Ignore late responses for a previous selection. Test missing and inaccessible records.

## Draft and role ownership

`TabPanel` unmounts inactive content by default. Opt a draft form into `keepMounted` only when its workflow needs it; inactive panels are hidden, inert, and outside the keyboard/accessibility flow. Alternatively, lift the draft to its existing controller. Keeping DOM mounted does not provide refresh persistence.

Customer 360 continues to own its recipient, editor, and composer state in the existing controllers. New form workflows must specify their customer/job key, reset boundary, failed-save behavior, and any persistence/recovery promise. Customer or staff/role changes must not expose another record's draft. Restricted panels must not render for the disallowed role; hiding them is not authorization.

Technicians use the same layout, hierarchy and shared controls as admins, with outdoor contrast and 48px field targets. Build a feature both roles have as one shared component, and change both views in the same pull request (owner 2026-12-22). Limit records to the technician’s assignments. Keep office pricing, monthly rates, costs, margins, revenue, payroll and private coworker data out of technician responses and screens. Preserve the existing visit balance due for collection and the technician’s own permitted quote amounts in the estimate tool. Check with an actual technician role. Admin Field view shows a technician's screens and answers; it is a preview, not a permission test.

## Required states

Every migrated page must deliberately render:

- Loading without layout collapse.
- Empty with its title and its button only (rule 22). A search with no matches says so.
- Error with retry when retry is safe.
- Disabled actions with a reason when the reason is not obvious.
- Partial data without presenting stale or missing metrics as zero.
- Mobile layouts without clipped tabs, off-screen actions, or nested page padding.

## Regression checks

Use the [admin QA commands and evidence paths](../development.md#admin-ui-checks) for the shell, shared controls and catalog.

- Add `// admin-ui-standard: v1` within the first 15 lines of each converted JS or JSX file. `client/src/__tests__/admin-ui-standard-guard.test.js` checks marked files for retired variants, red fills, native popups and search patterns.
- `scripts/check-static-ratchets.js` compares each changed staff screen with main, before a push and in CI. It blocks a new em dash, emoji, inline text under 14px, yellow or amber box, `secondary` or `danger` button, browser pop-up, or sentence under a label. Old ones may stay until their screen is cleaned up. To keep a sentence these rules allow, write `admin-ui-keep: safety` (or `error`, `warning`, `money`, `confirm`) in a comment on the line above.
- Add migrated files to `MIGRATED_ADMIN_FILES` in `client/src/__tests__/admin-waves-theme-guard.test.js` for color, SVG, text size and dark-mode checks. These tests cover their listed files and patterns. Verify rendered behavior separately.
- Run `node scripts/qa/admin-header-actions.cjs` for shared header or slider changes. Check short and overflowing rows, selection at both ends, one/two/many actions and both themes. Inspect the affected page as well.

## Per-page migration checklist

Before changing a page, record its current routes, query parameters, API requests, actions, role behavior, and mobile layout. After the change, verify:

1. Direct load, refresh, back/forward, and deep links.
2. All reads and mutations use the same endpoints and payloads.
3. Admin, CSR, and technician permissions remain correct.
4. Page title, spacing, cards, forms, tables, tabs, and overlays follow this contract.
5. Keyboard navigation, focus return, accessible names, and active states work.
6. Desktop and mobile layouts work at representative widths.
7. Focused tests and the production build pass.
8. Computed button/input/select sizes at 390, 700, 820, 1024, and 1440px, with fine/coarse pointers, portrait/landscape, and contracted keyboard viewport cases. Run `node scripts/qa/design-system.cjs` for the synthetic catalog checks; it uses the existing local frontend runner and never connects to the backend.
9. Record screenshot paths, exact checked commit/state, CI when applicable, and physical-device checks separately. Emulated viewport contraction is not an installed-iPhone keyboard/safe-area test.

Legacy cleanup is a later change. Do not delete the previous route or component in the same pull request that introduces its replacement.
