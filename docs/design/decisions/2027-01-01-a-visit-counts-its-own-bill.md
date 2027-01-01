# 2027-01-01: A finished visit counts its own bill

**Decision:** The money a finished visit counts on Pricing > Margins is its share of a paid year, else its own live bill, and only then the amount recorded at closeout or its planned price. Each night, visits whose bill changed after they were costed are counted again, and a finished visit with no costs gets them.

**Context:** The owner, 2027-01-01: "We need to make sure that every number is right and being rendered correctly for margins, or why even do margins?" A read-only check of the finished visits since October 1 found five causes of a wrong amount:
1. The price or the recorded amount won over the bill.
2. One first bill for several services was counted by its anchor visit in full, or split by guess.
3. A visit marked free by mistake, then billed and paid, stayed at $0.
4. A year paid after the visit was costed never reached it.
5. A visit closed by hand skips the step that writes its costs.

**Reasoning:**
- A bill several visits share gives each visit only its part: the lines with its id, else the one line of its service, else the bill split by the visits' own prices when there is one line a visit and all are the same service. If the bill does not say, the visit keeps its price. The whole bill is never put on one visit.
- A visit its record says nobody performed (inspection only, or declined) counts its bill, else $0.
- A bill of only a setup fee does not make a priced visit $0.
- The nightly run starts at visits of January 1, 2027. The owner reads the list of older visits before any of them changes, so they stay as they are until he says yes.
- The daily check "Visits against their bills" and the nightly run read the same list (`visitsAgainstBills` in `number-costs.js`), so what one names the other fixes.

**Revisit if:** the owner approves the older visits. Then move `RECOUNT_FROM` in `job-cost-recost.js` back, or count those visits again once.
