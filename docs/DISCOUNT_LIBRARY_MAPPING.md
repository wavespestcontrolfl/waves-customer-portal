# Square Discounts → Discount Engine Mapping
## Waves Pest Control — Complete Discount Key Reference

> Canonical mapping from Square discount line items to `discounts.discount_key` in PostgreSQL.
>
> **Auto-apply status:** The values in the last-but-one column are the
> original seed defaults. Current source migration `20260424000017` sets
> `is_auto_apply = false` for every discount, making the library manual-only.
> This document does not claim that migration has run in any particular live
> database; verify migration status before describing a deployed environment.

---

### Square Catalog → DB Mapping

| Square Discount Name | discount_key | Type | Amount | Eligibility | Original seed auto-apply | Stack Group |
|---|---|---|---|---|---|---|
| Custom Discount (Variable %) | `custom_percent` | percentage | 0 (set at apply) | None — admin assigned | No | — |
| Custom Discount (Variable $) | `custom_dollar` | fixed_amount | 0 (set at apply) | None — admin assigned | No | — |
| Family & Friends Discount | `family_friends` | percentage | 15% | Admin assigned | No | relationship |
| Military Discount | `military` | percentage | 5% | `is_military` flag | Yes | — |
| Multi-Home Discount | `multi_home` | percentage | 10% | `has_multi_home` flag | Yes | — |
| New Customer Discount | `new_customer` | fixed_amount | $149.99 | No completed services | No | promo |
| Pre-Payment Discount | `prepayment` | percentage | 5% | Prepayment flag | No | — |
| WaveGuard Gold Discount | `waveguard_gold` | percentage | 15% | Gold tier | Yes | tier |
| WaveGuard Member Discount | `waveguard_member` | percentage | 15% | Any WaveGuard tier (Bronze+) | No | tier |
| WaveGuard Member Free Annual Termite Inspection | `waveguard_member_wdo` (key kept) | percentage | 100% | Any WaveGuard tier + standalone Termite Inspection Service (`termite_inspection`) — never the real-estate WDO | Yes | — |
| WaveGuard Platinum Discount | `waveguard_platinum` | percentage | 20% | Platinum tier | Yes | tier |
| WaveGuard Referral | `referral` | fixed_amount | $25.00 | Referral flag | No | — |
| WaveGuard Silver Discount | `waveguard_silver` | percentage | 10% | Silver tier | Yes | tier |

### Also in DB (no Square equivalent)

| discount_key | Name | Notes |
|---|---|---|
| `waveguard_bronze` | WaveGuard Bronze | 0% — Bronze tier placeholder (no discount) |
| `senior` | Senior Discount | 5% for 65+. Not in Square; seed eligibility uses `is_senior`, but current source disables auto-apply |
| `neighbor_same_street` | Neighbor / Same-Street Discount | 5%, for neighbors on a street Waves already serves. Picked by staff (migration `20261129210000`). |
| `free_termite_inspection` | Free Termite Inspection | Legacy record — now superseded by `waveguard_member_wdo`. Still active for backward compat. |

**Not on the estimate picker since 2026-11-29** (migration `20261129210000`): `prepayment` and `referral`. Both rows stay active and still show for invoices.

---

### Stacking Rules

Discounts in the same `stack_group` compete — only the highest-priority one wins. Discounts without a `stack_group` or with `is_stackable: true` can combine freely.

**tier group** — Only one tier discount applies per invoice. Priority order: Bronze (0%) → Silver (10%) → Gold (15%) → Platinum (20%). The generic `waveguard_member` (15%) is also in this group as a fallback when tier isn't assigned.

**relationship group** — Family & Friends discount. Non-stackable within its group.

**promo group** — New Customer Special. Non-stackable within its group.

**Stackable discounts** (combine with tier): Military (5%), Multi-Home (10%), Prepayment (5%), Senior (5%), Referral ($25 — aligned to the $25/$25 referral program 2026-07-11), WaveGuard Member Free Annual Termite Inspection (100% on the standalone Termite Inspection Service only — never WDO), Custom % and Custom $.

### When to Use `waveguard_member` vs Tier Discounts

The tier-specific discounts (`waveguard_silver`, `waveguard_gold`,
`waveguard_platinum`) were originally seeded to auto-apply based on the
customer's `waveguard_tier` field. In current source they are manual-only after
migration `20260424000017`. The generic `waveguard_member` discount exists for
cases where:

1. A customer has an active WaveGuard membership but their tier hasn't been set in the system yet
2. Square was applying the flat "WaveGuard Member Discount" instead of tier-specific ones
3. Legacy invoices that used the generic 15% line item

Once all customers have proper tier assignments, `waveguard_member` can be
deactivated in favor of the tier-specific discounts if that operating policy
is approved. Re-enabling auto-apply would require a separate source and
migration decision.

---

### Bug Fix Applied

**Superseded 2026-09-28 (owner: "wdo is not free, if your a waveguard member you get a free annual termite inspection").** Migration `20260928190000` re-scopes both `waveguard_member_wdo` and `free_termite_inspection` from `wdo_inspection` back to `termite_inspection` (the standalone inspection, which now exists in the catalog). A WDO inspection is never free for members. The same migration un-archives the Termite Inspection Service at $0 but leaves it inactive until booking a $0 catalog service is safe. History: `20260408000002` had pointed `free_termite_inspection` at `wdo_inspection` and broadened eligibility to Bronze+.
