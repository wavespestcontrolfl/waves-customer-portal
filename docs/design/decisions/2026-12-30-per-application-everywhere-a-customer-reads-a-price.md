# 2026-12-30 — "Per application" is the price unit, "visit" is the day we come

**Decision:** Customer prices read "$90 per application", never "per visit". "Visit" names the day we come out. The cancellation text and email say what stopped, what continues and at what price, in the words Adam approved.

**Context:** Owner, 2026-12-30, asked "What do we do throughout? What's the better way to say it?" and answered "Yes." to changing the last four "per visit" wordings found on customer pages and to the pictured cancellation texts and emails. A price sentence approved earlier that day said "per visit", against the standing rule, because nobody ran the wording checker on it.

**Reasoning:** Quotes, the portal and live texts already say "per application", so a customer meets one unit. The cancellation tests now run `comms-lint` on every finished text and email, read from the live templates.

**Revisit if:** a service is priced by something other than an application, or a new customer message quotes a price without a `comms-lint` test.
