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
- A visit before January 1, 2027 that already counts an amount keeps it, whatever costs it again: the nightly run, an expense, Recalculate or a corrected time (`BILL_FIRST_FROM` in `job-costing.js`). The owner reads the list of older visits before any of them changes. Marking a visit free still makes it $0.
- The daily check "Visits against their bills" and the nightly run read the same list (`visitsAgainstBills` in `number-costs.js`), so what one names the other fixes. The check allows the $1 two screens can differ by rounding; the nightly run fixes a difference of a cent.
- A bill split by price is split in whole cents, so the visits together count exactly the bill.

**Revisit if:** the owner approves the older visits. Then move `BILL_FIRST_FROM` back, or count those visits again once.
