# 2026-12-24: The Truck tab is the day's whole itinerary, equipment included

**Decision:** The Truck tab opens with "Bring": each tool the day's visits call for, once, with its picture and its stops. Tools with no picture are plain lines under the pictures. It is a reminder with nothing to tap. Each stop card lists its service, time, customer, products and tools. The buy list plans every service and add-on, not only lawn and the pest house mix.

**Context:** The owner: "we should be doing all services. It should be a complete itinerary for the tech for the day." And: "if it's granule fertilization, you should have the spreader. If it's a cockroach treatment, you should have the B&G sprayer."

**Reasoning:** Nobody keeps a new list by day. A visit's tools come from its service's equipment checklist, from its products (granules need a spreader, a spray needs a sprayer its mix row names), and from `server/services/visit-gear.js` for work whose checklist names its tools in words only. A tool the truck is known to lack stays under "Missing" and is not repeated.

The buy list uses the Job Card's own amounts: one full backpack where a mix row allows that sprayer. A product with no set amount (gel bait, a trunk injection) is never guessed. The weekly alert says how many visits have one.

**Revisit if:** the owner sets amounts for baits and other products that have none, or wants tools checked off.
