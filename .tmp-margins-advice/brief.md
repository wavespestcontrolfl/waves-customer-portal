# Independent design review: one phone screen

You are one of three advisors working separately. Form your own view. Read-only: change nothing, send nothing, browse nothing. Look at every picture, and read the files in this folder. Start with one line naming the exact model you are.

## Who uses it
The owner of a small pest and lawn company in Florida: one truck, a second technician starting this month. He uses it mostly on his phone. He wants each service's margin goal in his head, and to see at a glance what is hurting him. The screen is for him only.

## The screen: Pricing > Margins (sample numbers, not real ones)
- pe-before-after.png: the version waiting to go live, beside the proposed one
- pe-phone-light.png, pe-phone-dark.png, pe-desktop-light.png: proposed, all rows closed
- pe-phone-pest-open-light.png, pe-phone-lawn-open-light.png, pe-phone-bee-open-light.png: proposed, one row opened in place by its arrow
- code/: how it is built. rules/: the house rules.

Target = what an average visit should keep by plan. Actual = what finished visits kept. Both are after technician labor, driving, products, card fees and free return visits; before office overhead and ads. "Low volume" = under 30 visits. Red Actual = under a 45% company floor, not under its own target. A group total shows only when every service in the group has a target.

## What he has said
1. Every service has its own row, very granular: "You know exactly what's kicking our ass and what's not."
2. Make the wording a little more private equity.
3. Drop the line of visits and dollars short under each name.
4. Should pest and one-time pest be together? Why aren't the rodent services together? Shouldn't it be alphabetical? How would private equity or an expert create this?
5. It must follow the anti-slop rules, the new admin UI rules, the content rules and the speed rules.

## Measured
The screen makes 1 request for the numbers. Live, the answer took 1.3 to 2.0 seconds end to end, about 0.13 of it connection, and was 100 KB for 3 months and 192 KB for 12. It holds everything an opened row needs.

## Answer, under 900 words
1. Verdict: ship it, ship it with changes, or redo it.
2. Layout: grouping, order, hierarchy, what the eye sees first, the chart against the list, wasted space and length on a phone, desktop, dark mode.
3. The opened row: does it tell him what to do? What is missing, extra or said twice?
4. Words: each label you would change, old and new, and any that is untrue for what is counted.
5. Rules: go through the three anti-slop rules, admin rules 1 to 31, the content rules and the six speed rules. List only the ones it BREAKS: rule, where, and the fix. Quote nothing you did not see.
6. Anything misleading to an owner or an investor.
7. Your top five changes in order. For each: what he gains, and whether it conflicts with something he said.
Say what you infer and what you could not check.
