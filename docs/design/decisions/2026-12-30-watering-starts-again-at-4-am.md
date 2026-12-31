# 2026-12-30 — A watering hold ends at 4 AM, and never says "until dry"

**Decision:** When a lawn treatment needs a wait before watering, every customer surface names the first 4 AM after that wait ends ("Hold off watering until Fri 4 AM"). It no longer adds "and it's dry". The watering text says to start at 4 AM.

**Context:** A Celsius visit's text said "Hold off watering until Thu 7 PM and it's dry." Owner: "there should be no until it's dry ... It's 2-3 days later ... we need to recommend people are watering in the morning ... starting at 4 a.m."

**Reasoning:** The hold is written once, in `lawn-watering-instruction.js`, and the text, report, PDF, app card and emails all read it. The printed time is only ever later than the product's own wait. Rain still counts from the end of that wait (`holdEndsAt`), so rain that night can replace the run. A product that must be watered in the same day cannot wait for morning, so it keeps its drying condition; a run that would not fit between 4 AM and its deadline keeps the wait's own end. The people-and-pets line is a separate label rule and still says "until it's dry". Visits already completed keep the words they were sent.

**Revisit if:** customers ask when they can water sooner than the next morning.
