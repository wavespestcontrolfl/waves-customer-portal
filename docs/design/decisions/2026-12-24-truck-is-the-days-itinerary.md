# 2026-12-24: The Truck tab is the day's whole itinerary, equipment included

**Decision:** The Truck tab opens with "Bring": each tool the day's visits call for, once, with its picture and its stops. Tools with no picture are plain lines under the pictures. It is a reminder with nothing to tap. Each stop card lists its service, time, customer, products and tools. The buy list plans every service and add-on, not only lawn and the pest house mix.

**Context:** The owner: "we should be doing all services. It should be a complete itinerary for the tech for the day." And: "if it's granule fertilization, you should have the spreader. If it's a cockroach treatment, you should have the B&G sprayer."

**Reasoning:** Nobody keeps a new list by day. A visit's tools come from its service's equipment checklist, from its products (granules need a spreader, a spray needs a sprayer its mix row names), and from `server/services/visit-gear.js` for work whose checklist names its tools in words only. A tool the truck is known to lack stays under "Missing" and is not repeated.

The buy list uses the Job Card's own amounts: one full backpack where a mix row allows that sprayer. A product with no set amount (gel bait, a trunk injection) is never guessed. The weekly alert says how many visits have one.

**Revisit if:** the owner sets amounts for baits and other products that have none, or wants tools checked off.

## Same day: picture rows, gas and stores

The owner preferred the "For tomorrow / Before you leave" reminder card drawn in the low-stock lane, so Bring uses its rows:
a 56px picture, the name, then the service and time (or "4 stops, first 9:00 AM"). Gear with no picture gets an icon on a
light-blue tile. This replaces the picture grid. Batteries come first, and read "Charge the ..." when the page shows a later day.

"On the way" is the first block. It says Get gas at 25% or less, and names each walk-in store that sells a product today's
visits are short of, with the first stop that needs it. A store that only ships is never a stop. No gas reading says nothing.

Trapping gear is snap traps, peanut butter, a headlamp or Milwaukee light, and gloves. Fasteners, the
marker and tag go with exclusion; bleach and bags with sanitation.

## Same day: names only

The owner found the page too wordy. Rows are a picture and a name; an amount or the gas left goes in parentheses. The stop counts,
times and "for stop" lines are gone, as is the tool list on each stop (Bring has it). Provoke is off the trapping gear. A product
a stop is short of carries its order button on that stop. This replaces the second lines described above.

## Same day: one page, running low first

The owner: "The running low needs to show up first. This is the most important. The load and the bring are secondary." The page
is now one column: Running low, On the way, Missing, Bring, Load. The Ready and Stops tabs and the stop cards are gone; Schedule
has the stops. The gas bar is gone: gas shows only as "Get gas" at 25% or less. A store is a stop only while an order bought there
is not received yet (`readPickups` in `server/services/truck-day.js`), not for being short. A technician's Running low is what
their own visits are low on; the office's is the whole list. This replaces the stop cards and the store rule above.

## Same day: every section slides

The owner: "everything should be on a slider ... It's much easier, much cleaner." Each section is one row of picture tiles that
swipes sideways (`SlideRow`), the next tile showing at the edge. From 1024px, where nothing swipes, the tiles wrap. On this page a
product to buy says only how much; the cart keeps the full lines. This replaces the picture rows above.

Then: "it should be one at a time ... The gas and the SiteOne should be in the top. Then it should be the products order." A slide fills
the row, with "2 of 12" beside the title. On the way leads the page, then the products to order, Missing, Bring and Load.

## Same day: any day, and one Low list

The page has Schedule's day strip, from today on. Everything below it is for the picked day. Titles are one word: Stops (gas and stores), Low,
Missing, Bring, Load. Low is what that day's visits are low on: out, not enough for the visit, or not enough for the week's booked
visits. The same product is never also under Load, and one already in the cart shows its count on every day. The office's list of
everything low, needed or not, is off this page; the cart still has it. Stops show with the next route only, because gas and
orders waiting are true now, not on a later day.
