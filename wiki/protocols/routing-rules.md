# Routing Rules — Waves Pest Control

**Summary:** Core routing logic for daily dispatch optimization in Southwest Florida. Covers cluster grouping, re-optimization triggers, drive time targets, and job ordering principles.

**Category:** protocols
**Tags:** routing, dispatch, optimization, drive-time, all-services

---

## Who Covers What (owner 2026-12-04, 2026-12-22)

Waves has **one technician today: Adam (the owner)**. Adam covers every service line in every served ZIP.

The second technician starts January 18, 2027, rides along with Adam for two weeks, and runs his own route from February 1. From then **he takes all visits, for every service, in every served ZIP, and Adam takes the overflow**. This replaces the November split by service line.
- **Overflow:** visits past the second tech's 12-stop day, and visits on his days off.
- **License or training first:** WDO inspections need the license category, and Arborjet injection needs its training.
- **Days:** the second tech works Mon–Thu. Adam's planned normal schedule is Wed–Sun, and he is available Mon–Sun for overfill (owner 2026-11-28).

Do not split work between techs by ZIP cluster. Group a day's stops by geography for drive time only.

## Route Building Order

1. Group each tech's jobs for the day by geography
2. Score each job using the job scoring formula
3. Anchor first stop: highest-score job nearest to tech's home zip
4. Subsequent stops: maximize cluster density × job score — minimize backtracking
5. Place high-score jobs (≥80) at natural positions — never bury them after low-score stops
6. Recurring jobs form the backbone; one-time jobs slot into geographic gaps
7. Inspection/estimate jobs get dedicated time blocks — never back-to-back with full service jobs
8. A full day is 12 stops per tech (owner 2026-11-22); 16 is a stretch day only

## Drive Time Targets

- Drive time < 25% of total shift (target 20%)
- Maximum single drive between stops: 30 minutes
- Flag any stop requiring 30+ min — consider moving to adjacent day or different tech
- Daily mileage target: < 60 miles per tech

## Re-Optimization Triggers

- **Cancellation:** Pull next best density-matched stop forward. Log result.
- **Same-day add-on:** Score new job, find best insertion point by zone proximity
- **Callback/retreat:** Insert at first available slot for original tech — flag as priority
- **Weather delay:** Re-sequence lawn/exterior jobs later in day; keep interior pest stops in place

## Recurring vs One-Time Routing

- **Recurring days:** Anchor on dense neighborhoods, up to 12 stops per tech, tight geography
- **One-time days:** Score-first ordering, accept wider geography, fewer stops per tech
- **Mixed days (default):** Recurring stops as backbone, one-time jobs fill in gaps by zone

## Shift Structure

- Start: 7:30–8:00 AM first stop
- No lunch break is scheduled (owner 2026-11-24); every clocked minute is paid. Do not hold a midday gap.
- End: auto-dispatch places no stop that ends after 5:00 PM (`DAY_CLOSE`), or 6:00 PM with `GATE_SHARED_ARRIVAL_WINDOWS` on (`PACK_CLOSE_MIN`). The route check ends the day at 8:00 PM, drive home included (`DISPATCH_DAY_END`)
- Estimates/inspections: prefer 9–11 AM or 2–4 PM (customers more available)
