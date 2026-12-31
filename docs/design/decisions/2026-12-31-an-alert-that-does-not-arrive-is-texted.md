# 2026-12-31 — An alert that does not arrive is texted

**Decision:** The app tells us when an alert showed up on the phone. A visit alert that no phone confirms is sent as a text: after 2 minutes for "on the way" and "arrived", after 5 minutes for the rest, never after 8 PM. Visit reminders says so in one line: "If an alert doesn't reach your phone, we'll text you." Built switched off (`GATE_APP_BACKUP_TEXTS`).

**Context:** Customers who had not opened the app for three days got texts instead of alerts, though most of them would have seen the alert. The owner asked what the best apps do, and wants fewer paid texts without missed news.

**Reasoning:** Apple and Google accept an alert without saying whether the phone showed it, so the three-day rule was a guess. A receipt from the phone is a fact. A late alert can mean a customer gets both, which the owner accepted. Phones on an older app version cannot confirm, so they keep the three-day rule. Bills and payment problems are unchanged.

**Revisit if:** many customers get both the alert and the text, or phones confirm alerts that customers say they never saw.
