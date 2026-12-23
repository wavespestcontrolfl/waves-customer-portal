# 2026-12-22 — Office and technician views are built together

**Decision:** When the office and technicians both have a feature, it is one shared component in the admin design, and a change to it ships for both in the same pull request. Emergency (SOS) and the Schedule tab are the first. Emergency numbers are in Quick Links for both roles, so the SOS button left Schedule > Resources, and the copy still on Today has the same layout. A technician's Schedule tab opens on the stops, as the office's does; their notice cards sit on the Scoreboard tab they land on, or on Schedule while the scoreboard is off.

**Context:** The owner opened SOS in Field view and did not recognize it. Its contents were already shared with Messages, but the pop-up around them and a set of style overrides belonged to the older field design. The owner asked for technician screens to mirror the office's, and for all later builds to cover both.

**Reasoning:** Two looks for one feature drift apart, and each fix has to be made twice. The technician version leaves out only what that role may not see or do. The technician's Menu also lists Protocols, Reports, Resources and, while it is on, Scoreboard, because they were only findable as tabs inside Schedule.

**Revisit if:** a field task needs a layout that does not work for the office.
