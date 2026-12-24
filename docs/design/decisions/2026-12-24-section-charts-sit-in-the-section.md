# Dec 24, 2026: A section's own charts sit in that section

**Decision:** The Dashboard holds company-wide charts (revenue, recurring revenue, cash, new recurring customers). A chart about one section's work sits in that section, and in one place only. Quotes is first: "Speed to lead" above Leads and "Results" above Estimates.

**Context:** The owner: "macro charts within the dashboard and have micro charts, not the same charts, not redundant charts, but like a speed to lead for the estimates, or a accepted estimates versus expired estimates ... would be more wise to tag those into estimates rather than the dashboard."

**Reasoning:** The people who answer leads and send estimates work in Quotes and rarely open the Dashboard's Growth section. This reverses the part of `2026-12-23-quotes-leads-and-estimates-only.md` and `2026-12-23-calls-tab-list-only-and-centered-rows.md` that moved section reports to the Dashboard because they repeated it. They do not repeat it now: Sales capture, Estimate funnel and Response Speed leave the Dashboard in the pull request that follows this one. Each card is one row with its headline number until it is opened, so the list stays near the top.

The typical time to first contact leaves out leads nobody contacted, so the card also shows how many were never reached.

**Gone with the old charts:** the funnel's "What leads asked for" by service, and the Dashboard period picker on these numbers.

**Revisit if:** the office wants another period on these cards.
