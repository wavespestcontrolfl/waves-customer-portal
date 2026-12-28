# Visit Hold & Tech #2 Service-Line Split States

Plain-English reference for two scheduling state systems that must stay in sync
between code, tests, and operations before Tech #2 starts full routes:

1. **Visit Hold ("customer will call")** — `scheduled_services.held_at` / `hold_released_at`
   (owner ruling 2026-11-27, `GATE_VISIT_HOLD`).
2. **Tech #2 Service-Line Split** — the split built into the code, NOT in use
   (owner rulings 2026-11-21 / 2026-11-22, `GATE_SERVICE_LINE_MAP`; replaced 2026-12-04).

The guard test `server/tests/visit-hold-and-tech-split-states.test.js` pins the
allowed states, writer files, and service-line maps below directly to code.
Change the code -> update this page in the same PR.

---

## Part 1 — Visit Hold Lifecycle

A held visit stays `pending` or `confirmed` in `scheduled_services.status` so
plan-count readers still see it, while `held_at IS NOT NULL` pulls it off the
route, stops reminder texts/emails, frees its booking hour, and blocks
automated moves.

```mermaid
stateDiagram-v2
    [*] --> ActiveScheduled : Booked (pending / confirmed, held_at = NULL)
    ActiveScheduled --> OnHold : Office or Tech puts on hold (held_at = now)
    OnHold --> OnHold : Day 14 reached -> 1 office call-back bell (never repeats)
    OnHold --> ActiveScheduled : Office releases hold (future/today original slot still free)
    OnHold --> ActiveScheduled : Office or Customer reschedules (past-date or slot-taken holds must reschedule)
    OnHold --> Skipped : Next recurring plan visit comes first (auto-closes quiet, no make-up)
    ActiveScheduled --> Completed : Visit performed
    ActiveScheduled --> Cancelled : Single cancel -> make-up / series rules
```

### Hold Rules (Pinned to `server/services/visit-hold.js`)

| Rule | Value | Meaning |
|---|---|---|
| Holdable statuses | `pending`, `confirmed` | Live unstarted visits only (grouped stops and unclaimed estimate reservations refused with 409). |
| Held sibling sentinel | `on_hold` | Non-anchor held siblings are counted by series sweeps but never moved. |
| Day-14 call-back bell | `14` days (`BELL_DAY`) | Raises ONE office bell per customer, however many visits are held (`visit-hold-day14:<id>` of the visit held longest); stays open until the hold ends (neither the 3-day nor the 30-day close takes it, owner 2026-12-28), then closes itself, and a visit still held then rings its own. |
| Quiet series close | `skipped` | When the next recurring visit in the same plan series arrives first, the held visit closes as `skipped` with no customer text and no make-up visit. |
| Slot-taken release fence | `409 SLOT_TAKEN` | While held, the hour counts as free; releasing checks occupancy and refuses if booked (office reschedules instead). |
| Past-date release fence | `409 past_date` | If the original scheduled date is before today in Eastern time, `releaseVisitHold` refuses even if the slot is empty; staff must reschedule the visit to release the hold. |

### Authorized Writers of `scheduled_services.held_at` / `hold_released_at`

Only three production files under `server/` may write `held_at` or
`hold_released_at` on `scheduled_services`:

| File | Writes | When |
|---|---|---|
| `server/services/visit-hold.js` | Set `held_at`, clear `held_at` + stamp `hold_released_at` | `putVisitOnHold`, `releaseVisitHold`, `closeHeldVisitAsSkipped`, `releasePatchFor`. |
| `server/services/rebooker.js` | Clear `held_at` + stamp `hold_released_at` | Office or customer reschedule moves a held visit (`releasesHold`). |
| `server/services/intelligence-bar/schedule-tools.js` | Clear `held_at` + stamp `hold_released_at` | Staff reschedules a held stop through the Intelligence Bar (`ibMoveReleasesHold`). |

---

## Part 2 — Tech #2 Service-Line Split (Base Service-Line Map)

> **Not in use.** On 2026-12-04 the owner replaced this split: Tech #2 covers every service.
> `GATE_SERVICE_LINE_MAP` was removed from production on 2026-12-14. The split below is still
> what the booking code was built for; the handover script now moves every line. From Jan 18 the map is planned to name Tech #2 on every line. For the plan, read `docs/tech2-jan1-switchboard.md`.

The table below is the **base service-line map** across served ZIPs.
Adam covers gaps on Tech #2's days off (Fri–Sun) or absences.

**Territory override (`GATE_TERRITORY_ROUTING`):** When `GATE_TERRITORY_ROUTING` is on, a visit's ZIP has an assigned territory technician, and the line has a cover technician, `line-technician.js` overrides the home tech to the ZIP's territory technician for `TERRITORY_LINES` (`general`, `mosquito`, `rodent`, `termite`), with the line's own home (else gap) tech covering gaps. Territory routing follows `GATE_SERVICE_LINE_MAP`'s mode: `shadow` only records the territory choice in `service_line_pick_shadow`, while `live` routes bookings by it. `lawn` and `exclusion` always keep the base service-line map; when the gate is off, the ZIP is unmapped, or no cover exists, the base service-line map applies unchanged.

```mermaid
flowchart LR
    Job["New Visit or Assessment"] --> Check{"Base Service Line"}
    Check -->|"general, mosquito, rodent (trap/bait), termite / WDO"| TerrCheck{"GATE_TERRITORY_ROUTING on + mapped ZIP + cover?"}
    Check -->|"Waves Assessment (pest/mosquito/termite only, incl. pest + mosquito)"| TerrCheck
    TerrCheck -->|"No (base map)"| Tech2["Tech #2 (Home) · Adam covers gaps"]
    TerrCheck -->|"Yes (live routes; shadow records only)"| ZipTech["ZIP Territory Tech (Home) · Line home/gap covers gaps"]
    Check -->|"lawn (lawn, T&S, palm) or exclusion (seal, inspect, 1st rodent, sanitation)"| Adam["Adam Only (Home)"]
    Check -->|"Waves Assessment (any owner family present, or blank/unrecognized interest)"| Adam
```

### Base Service Lines (`CAPABILITY_CATEGORIES`)

**Home Tech** is who takes the line's booked visits when `ops/agents/second-tech-handover.js` runs (`MOVABLE_LINES`): every line, by the owner's 2026-12-22 ruling that Tech #2 takes all visits and Adam takes the overflow. WDO inspections and Arborjet injections stay with Adam until Tech #2 is licensed and trained. The chart above and the rodent key split below show the older split still built into the booking code (owner 2026-11-21).

| Line | Home Tech | Default Window | Catalog Categories (`CATALOG_CATEGORY_LINES`) |
|---|---|---|---|
| `general` | Tech #2 | Early morning (8–10 AM) | `pest_control` |
| `mosquito` | Tech #2 | Early morning (8–10 AM) | `mosquito` |
| `rodent` | Tech #2 | Early morning (8–10 AM) | `rodent` *(only trap/bait keys — see split below)* |
| `termite` | Tech #2 | Early morning (8–10 AM) | `termite`, `wdo` |
| `lawn` | Tech #2 | Late morning (10 AM–12 PM) | `lawn_care`, `tree_shrub` |
| `exclusion` | Tech #2 | Early morning (8–10 AM) | *(by key/name: sealing, inspection, sanitation, first rodent visit)* |

### Rodent Key Split (`CATALOG_KEY_LINES`)

- **Adam (`exclusion`):** `rodent_exclusion`, `rodent_exclusion_only`, `rodent_trapping_exclusion`, `rodent_trapping_exclusion_sanitation`, `rodent_trapping_sanitation`, `rodent_wire_mesh`, `rodent_bird_box`, `rodent_sanitation_light`, `rodent_sanitation_standard`, `rodent_sanitation_heavy`, `rodent_inspection`, `rodent_general_one_time`, `rodent_dead_animal_removal`, `rodent_dead_animal_sanitation`.
- **Tech #2 (`rodent`):** `rodent_trapping`, `rodent_trapping_followup`, `rodent_trap_check_additional`, `rodent_bait_quarterly`, `rodent_bait_setup`, `rodent_monitoring`, `trap_only_retainer_monthly`, `trap_only_retainer_plus`, `trap_only_retainer_standard`.
- **Unlisted `rodent` key fallback (`lineForCatalogRow`):** If a `rodent`-category catalog row is not listed in `CATALOG_KEY_LINES`, `lineForCatalogRow` falls back to its display name via `classifyServiceCategory`: trap/bait/retainer/monitoring names (e.g., "Bait Station Refill") route to Tech #2 (`rodent`), while any exclusion/sealing/sanitation/inspection/dead-animal/wildlife wording overrides to Adam (`exclusion`).

### Shadow & Live Booking Sources (`SOURCES`)

`book`, `phone_live`, `after_call`, `estimate_accept`, `office_auto`, `night_run`.
