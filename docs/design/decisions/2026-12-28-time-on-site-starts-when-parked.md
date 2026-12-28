# 2026-12-28 — Time on site starts when the truck parks

**Decision:** The truck's GPS marks the arrival when the engine turns off within 175 m of the house, or when the truck stands still (2 mph or less) within 55 m. A truck still rolling in no longer marks it.

**Context:** The engine-off rule (owner 2026-11-01) kept an older one beside it: within 55 m, any speed up to 20 mph marked the arrival. In October 2026 that fired a median 12 seconds before parking, and more than 42 seconds before on one visit in ten. The owner saw a clock that started about a minute early.

**Reasoning:** Standing still stays as a second sign because 23 of 144 GPS arrivals in October had no engine-off near the house, for example a truck left running for the A/C. The arrival text to the customer uses the same mark, so it goes out at parking too.

**Revisit if:** arrivals are missed (audit action `gps_arrival.not_marked`, reason `awaiting_engine_off`).
