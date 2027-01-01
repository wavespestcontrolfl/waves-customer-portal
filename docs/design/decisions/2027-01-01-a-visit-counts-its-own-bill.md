# 2027-01-01: A finished visit counts its own bill

**Decision:** The money a finished visit counts on Pricing > Margins is its share of a paid year, else its own live bill, and only then the amount recorded at closeout or its planned price. Each night, visits whose bill changed after they were costed are counted again, and a finished visit with no costs gets them.

**Context:** The owner, 2027-01-01: "We need to make sure that every number is right and being rendered correctly for margins, or why even do margins?" A read-only check of the finished visits since October 1 found five causes of a wrong amount:
1. The price or the recorded amount won over the bill.
2. One first bill for several services was counted by its anchor visit in full, or split by guess.
3. A visit marked free by mistake, then billed and paid, stayed at $0.
4. A year paid after the visit was costed never reached it.
5. A visit closed by hand skips the step that writes its costs.

**Reasoning:**
- **The rule, in one place (`server/services/visit-bills.js`): every live bill's service cents are split once over every visit on it, and a visit's amount is the sum of its shares.** Who is on a bill, and whose each line is, is read from the bill and not from the visit that asks, so the shares always add up to the bill to the cent. A test mixes lines, links, discounts and siblings at random to hold this.
- On a bill: the visit it is linked to (itself or through its service record), the ones the office named on it, the ones stamped with a plan's first bill, and the ones its lines name. A first bill from before that stamp covers only the visits it is linked to or names: another visit of the same estimate and day may bill on its own. A line goes to the visit it names, else to the one visit of its service, else (one line a visit, all of one service) it is split by the visits' own prices. A line of no service on the bill goes to the one visit still without a line, else to the visit the bill is linked to.
- If a bill does not say whose line is whose, no visit counts a part of it and each keeps its price. Nothing is guessed.
- A visit on a bill that charges only the other visits counts $0.
- Two live bills for one visit both count. The same service for the same amount billed twice counts once, also when one of the two bills is shared with other homes. Either way the office already gets "may be billed twice".
- A bill linked to no visit gives a visit only its own charges: the line that names it, or the one line that names its service on its day. Its other charges are nobody's.
- An old service record may name no visit. A bill linked to one and to another visit does not say whose charge is whose, so each keeps its price, unless every charge on it names its visit.
- An amount from money that no longer stands (a bill void or cancelled since, a paid year taken back) is not kept: that charge was a mistake or was replaced. A visit with a price goes back to it. A visit with no price is counted as if never billed, but only when it holds the amount that bill or year gave. Any other amount stays as stored. The nightly run does this from January 1, 2027 on.
- A visit whose bill was fully refunded counts $0, priced or not, unless a live bill or a standing paid year charges it: the money was given back. A visit done under a paid year that was fully refunded since counts $0 too, when it still holds the year's stamp. Without the stamp nothing says whether it was done before the refund, so it goes back to its price. A bill refunded in part still counts in full.
- A visit its record says nobody performed (inspection only, or declined) counts its bill, else $0.
- A bill of only a setup fee does not make a priced visit $0.
- A visit before January 1, 2027 that already counts an amount keeps it, whatever costs it again: the nightly run, an expense, Recalculate or a corrected time (`BILL_FIRST_FROM` in `job-costing.js`). The owner reads the list of older visits before any of them changes. Marking a visit free still makes it $0.
- The daily check "Visits against their bills" and the nightly run compare by the same rule (`visitsAgainstBills` in `number-costs.js`), so what one names the other fixes. The nightly run takes a visit only when it has no cost row at all or its row holds another amount; what Margins leaves out, such as a record meant to stay incomplete, plays no part. A cost row is the visit's by its visit, else through its service record (`costRows` and `COST_VISIT` in `job-costing.js`); the same rule finds the row to compare and the row to write, so a repair never adds a second. It compares with what costing itself would count, so a visit counted again is off the list and a second run writes nothing. The check allows the $1 two screens can differ by rounding; the nightly run fixes a difference of a cent.

**Revisit if:** the owner approves the older visits. Then move `BILL_FIRST_FROM` back, or count those visits again once.
