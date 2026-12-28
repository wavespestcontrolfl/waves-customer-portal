# 2026-12-28: Tank amounts say what to measure with

**Status:** Accepted (owner 2026-12-28, "Yes")

**Context:** Most products come with their own measure, but the portal named only the Antapex cup. The owner showed the Celsius cup, the Blindside, Antapex and Arena tubes and the Crosscheck bottle, and named the rest.

**Decision:** Under a tank amount, on job cards and in Mix, one line says "Measure with: Tip-to-pour bottle". Office and technicians see the same line (`client/src/lib/measure-with.js`). No rate or amount changes.
- The Celsius cup starts at 0.17 oz, the 4 gallon amount. Below it the line says the gram scale, in grams.
- Arena goes on the gram scale: its tube is marked in whole ounces.
- Surfactant has no measure of its own: marked spoons kept only for chemicals.
- A dry cup is only for its own product. Its lines are that product's weight, and the Arena tube says "Not for use with other products."

**Not covered:** products whose measure is not known yet get no line.
