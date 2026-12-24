# Service Line Dispatch Rules

**Summary:** Which technician to assign to each service type, license requirements, time estimates, and upsell flags per service line. Single source of truth for tech-to-job matching logic.

**Category:** services
**Tags:** dispatch, assignment, license-requirements, time-estimates, upsell, service-lines

---

## General Pest Control
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow
- **License required:** Pest control
- **Estimated time:** 30–45 min residential, 45–60 min commercial
- **Recurring:** Yes — backbone of route
- **Upsell flags:** Mosquito add-on, rodent stations, perimeter+interior upgrade, WaveGuard enrollment
- **Callback rule:** Route to original tech when available same day

## Termite (Bora-Care / Termidor / Foam Drill)
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow, with the license category
- **License required:** Termite treatment license
- **Estimated time:** 2–4 hours (Bora-Care full install), 60–90 min (spot/foam)
- **Recurring:** Bora-Care is one-time + annual renewal; Termidor pre-slab is pre-construction only
- **Upsell flags:** Annual renewal contract, moisture barrier, exclusion package
- **Hard limit:** Max 2 termite jobs per day — never schedule back-to-back with full route day

## WDO Inspection
- **Who:** Adam today; the second tech once he is licensed for WDO, Adam for overflow
- **License required:** WDO license (only Adam holds it today)
- **Estimated time:** 45–90 min depending on property size
- **Recurring:** No — pre-sale or annual
- **Upsell flags:** Termite treatment if evidence found, full pest program enrollment
- **Priority:** High revenue + high upsell conversion — protect slot, never bump

## Lawn Care (Fertilization / Weed / Fungicide)
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow
- **License required:** Lawn & Ornamental (FDACS)
- **Estimated time:** 20–45 min by sq footage
- **Recurring:** Yes — 9x or 12x per year programs (6-visit retired for new sales; owner 2026-10-01)
- **Upsell flags:** PGR (T-Nex), soil amendment (humic/fulvic), aeration/seeding, tree & shrub add-on
- **Weather rule:** Reschedule if rain forecast within 1 hour of appointment

## Mosquito Control
- **Who:** Any licensed tech
- **License required:** Pest control
- **Estimated time:** 20–30 min per property
- **Recurring:** Seasonal program (9 visits/year) or monthly program (12 visits/year)
- **Upsell flags:** WaveGuard Gold/Platinum upgrade, automatic misting system design visit (see Mosquito Misting Systems below), tick/flea add-on
- **Seasonality:** High demand April–October in SWFL — push promos starting March

## Mosquito Misting Systems
- **What it is:** Permanent automatic misting system (pump unit + tubing + nozzles) that Waves designs, installs, and maintains. Separate from the seasonal (9x) / monthly (12x) barrier program above. Catalog key `mosquito_misting_system` (lead-only).
- **Who:** Licensed tech whose license categories include GHP (the `mosquito_misting_system` catalog row requires GHP, and closeout enforces it). Design visit: Adam or a senior tech.
- **Estimated time:** Design visit 45–60 min. Install: 2 techs, 1–2 days for ~30–40 nozzles (longer for pools, stone walls, second zones). Monthly service stop 20–30 min; quarterly full service 45–60 min.
- **Pricing:** No calculator price. Quoted after the on-site design visit; pricing is owner-pending. Never quote a number on the phone.
- **Booking:** Not self-bookable. Web leads arrive as "Mosquito Misting System"; schedule a design visit.
- **Upsell flags:** Standing-water/larvicide service, barrier treatment for areas the system doesn't cover.
- **Protocol:** See `wiki/protocols/mosquito-misting-systems.md`.

## Tree & Shrub Care
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow. Arborjet injection needs its training first
- **License required:** Lawn & Ornamental; Arborjet cert for injections
- **Estimated time:** 45–90 min
- **Recurring:** 6x (Standard default) or 9x (Enhanced upsell) per year (4x Light retired for new sales; owner 2026-09-24)
- **Upsell flags:** Palm trunk injections (assessment-only for public requests; read live pricing settings — never quote prices from this page), whitefly treatment, fungicide rotation
- **Hard rule:** Arborjet palm injection is for a trained tech only (Adam today)

## German Roach Treatment
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow
- **License required:** Pest control
- **Estimated time:** 60–90 min (full protocol — gel, IGR, crack/crevice)
- **Recurring:** Book 14-day and 30-day follow-ups immediately at time of first service
- **Upsell flags:** Quarterly general pest program after resolution
- **Flag:** Auto-schedule follow-up slot at booking

## Stinging Insect Removal
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), Adam for overflow
- **License required:** Pest control
- **Estimated time:** 30–60 min
- **Recurring:** No — one-time
- **Upsell flags:** Quarterly perimeter pest program, exclusion

## Rodent Bait Stations (Contrac + Protecta Evo)
- **Who:** Adam today; the second tech first once he runs his own route (January 18, 2027), including the first rodent visit, the rodent inspection and sealing/exclusion (owner 2026-12-22), Adam for overflow
- **License required:** Pest control
- **Estimated time:** 30–45 min (setup), 20 min (monitoring visit)
- **Recurring:** Quarterly monitoring, billed per application. Code-default footprint ladder: up to 1,750 sqft $79/4 stations; 2,750 $89/5; 3,750 $99/6; 4,750 $109/7; 5,750 $119/8; 6,750 $129/9. Above 6,750 sqft, add one station and $10 per application for each additional 1,000 sqft.
- **Upsell flags:** Exclusion package, interior general pest add-on
- **Billing:** Per quarterly application. Annual/12 is reporting only. The code-default standalone setup is $99 and is waived when another qualifying recurring service supplies WaveGuard membership.

## Callback / Retreat
- **Who:** Original tech first; if unavailable → best-rated tech for that service type
- **License required:** Same as original service
- **Estimated time:** Same as original + 15 min buffer
- **Recurring:** No — priority insert
- **Hard rule:** Must complete within 5 business days of original service date
- **Score boost:** +15 pts — renewal retention is high value
