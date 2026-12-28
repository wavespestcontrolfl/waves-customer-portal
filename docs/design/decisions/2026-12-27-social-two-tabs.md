# 2026-12-27 — Social is two tabs, Posts and Dashboard

**Decision:** The admin Social section has two tabs. Posts shows what did not go out (with Fix), what is next (with Unschedule) and what was posted, with + Post and Pause above. Dashboard shows the charts. The Campaigns, Publish, Templates, Calendar, RSS, Audit, Graphics and Competitors screens are gone.

**Context:** Social had ten screens. Production logs from Nov 29 to Dec 27 show nobody saved, posted, approved or scheduled anything from them. A post that failed was marked Published, so nobody saw it.

**Reasoning:** A weekly job writes and schedules the posts, and Autopilot stays off (owner 2026-12-27). What the office needs is to see what did not go out and fix it. A list in time order answers that; a month grid does not. Campaigns and Publish did the same job, so + Post replaces both. Saved posts, drafts and settings stay in the database.

**Revisit if:** the weekly job stops, or the office starts planning posts by hand weeks ahead.
