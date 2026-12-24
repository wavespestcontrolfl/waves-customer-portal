# 2026-12-23 — Pest band sprayer tests, and a weaker Crosscheck mix when a sprayer runs heavy

**Decision:** The 6 ft outside pest band is mixed for a target of 1.5 gal per 1,000 sq ft until a sprayer is tested with water. A tested sprayer uses its own number. Over 1.6 gal per 1,000 sq ft the app lowers Crosscheck Plus so it never passes 1 fl oz per 1,000 sq ft, and tells the technician why. It never blocks the visit.

**Context:** The owner set the target, asked for calibration by sprayer, nozzle, pressure, technician and method, and chose lowering the mix over blocking it.

**Reasoning:** Tests are in their own table, `sprayer_method_tests`. `equipment_calibrations` holds one active number per sprayer, read by the lawn plan, the job card and the reports; a pest number there would change lawn mixes. The visit does not say which nozzle or pressure is on, so the highest output that fits the visit is used: the weakest mix. The FlowZones' standing 2.0 gal estimate is for area-rated products and is not a test, so it does not lower the mix.

**Revisit if:** a visit records its nozzle and pressure, or another way of spraying needs its own test.
