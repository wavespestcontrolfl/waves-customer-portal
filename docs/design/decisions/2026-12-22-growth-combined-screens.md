# 2026-12-22 — Referrals, Newsletter, Quotes and Blog each lose a screen that repeated another

**Decision** The owner asked for overlapping admin screens to be combined and for one-word names.

- Referrals: Dashboard and Analytics are one Overview. All-time totals and this month's results are labelled as such.
- Newsletter: Dashboard is folded into History, which is now the first tab. Upcoming events sit under the event inbox on Automation › Events.
- Quotes: Sources and Analytics are one Sources screen. Follow-Up is written Followup.
- Blog: the hidden Calendar tab is gone. It was the same calendar Social shows.

**Why** Each pair showed the same people, sends or sources twice. The two Referrals screens also disagreed on rewards and ROI: Analytics counted rewards for every converted referral, Dashboard only those earned or paid.

**Retained** Every figure, table, action, filter and warning that was not a repeat. Rewards and ROI use the earned-or-paid definition from `/admin/referrals/stats`, and appear once. Each source's phone number and revenue moved from the Phone number ROI table into the Lead sources table. Old addresses still work: `referrals?tab=analytics` opens Overview, `newsletter?tab=dashboard` opens History, `leadsTab=analytics` opens Sources and `blog?tab=calendar` opens Social's calendar.

This replaces the "every Newsletter tab" retention in `2026-12-22-seo-newsletter-duplicates.md`.
