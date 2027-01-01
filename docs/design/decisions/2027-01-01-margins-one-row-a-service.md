# 2027-01-01: Margins has one row a service

**Decided:** Pricing > Margins has one row each for Pest, One-time pest, Lawn, Tree and shrub, Mosquito, Rodent, Termite and Specialty pest (owner: "quarterly, bi-monthly, monthly should just be pest"; "Shouldn't rodent be combined?"). A row opens to its plans and jobs. "Bi-monthly" replaces "Every other month".

- Each row and each line in it shows Should, Made, its visits and the dollars it fell short: what the goal would have kept on the visits done, less what they kept. The largest shortfall is first.
- Recurring and One-time are headings inside a row that has both. Should and Made use the same visits, so the gap between them is fair. One big Bora-Care job can set Termite's figure; it also has its own line.
- One-time pest is a row of its own. It bills about twice a plan's visit, so it would flatter Pest.
- Both figures count each line by the visits it really had in the time shown (`client/src/pages/admin/margin-groups.js`). With no visits the mix is not known, so the row says "No goal". It also does when a line with visits has no goal of its own, and then names that line. A mix is never guessed.
- Under 10 visits: "Too few", no Made. 10 to 29: Made, marked "Few visits". From 30: Made alone.
- A visit whose name fits no line is under "Other visits" of its service, or of a row called Other. It has no goal and is in no figure. So the lines and the free visits add up to every visit.
- An opened service starts with where its shortfall comes from, in dollars over the visits shown. What went better than planned has a minus, so the parts add up to the shortfall. "Other costs" is all that is not labor, driving or products.
- The screen opens on 3 months.

**Changes:** the list in [2026-12-30](2026-12-30-margins-should-beside-made.md). What Should and Made count stays as it was.
