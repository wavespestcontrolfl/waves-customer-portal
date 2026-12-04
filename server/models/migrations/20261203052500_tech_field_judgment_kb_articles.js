/**
 * Seed 3 technician-visible (`visible_to_techs = true`) field judgment SOP
 * articles in `knowledge_base` (General Pest & Cockroach, Termite & WDO,
 * Mosquito & Misting; owner ruling 2026-12-02). Idempotent (`FOR UPDATE`),
 * zero prices/mL/banned claims, and non-destructive `down()` no-op.
 */
const MIGRATION = '20261203052500_tech_field_judgment_kb_articles';
const AUDIT_ACTION = 'knowledge_base.seed_tech_field_rules';

const ARTICLES = [
  {
    path: 'protocols/pest-cockroach-field-judgment-rules.md',
    slug: 'pest-cockroach-field-judgment-rules',
    title: 'General Pest & Cockroach — Field Judgment Rules',
    category: 'protocols',
    summary: 'Stop order, FlowZone vs B&G split, access calls, rate-dependent Taurus SC limits, cockroach 2-visit rules, and Bee & Wasp/office escalations.',
    tags: ['pest', 'cockroach', 'german-roach', 'taurus', 'crosscheck', 'antapex', 'field-rules', 'protocols'],
    content: [
      '# General Pest & Cockroach — Field Judgment Rules',
      '',
      'Short, owner-approved field calls for recurring general pest, one-time pest, and cockroach visits. Follow product labels on every stop.',
      '',
      '## 1. Normal Recurring Pest Stop Order & Equipment',
      '- **Order of work:** Knock first, then walk the exterior. Inside vs outside order follows whichever the customer prefers.',
      '- **Exterior sequence:** Sweep webs and inactive wasp nests (eaves, window frames, door frames, lanai). Check the job-card Taurus SC yearly eligibility counter first: when eligible, apply the Taurus SC foundation band (1 ft up by 1 ft out) with a FlowZone backpack (skip Taurus when ineligible). Then apply LESCO Crosscheck Plus (with LESCO 90/10 Nonionic Surfactant or approved generic Surf-AC 910) as the 6 ft exterior perimeter band with a FlowZone backpack (two FlowZones, or rinse thoroughly between swaps) — except at homes with Trelona termite bait stations, where you NEVER spray Crosscheck over or around bait stations. If you see a live wasp or hornet nest, do not sweep it — stop and follow the Bee & Wasp Control Protocol (identify species from 15 ft back first; escalate Aggressive Colony jobs and honey bees to Adam or the office).',
      '- **Included every stop:** Sweep webs and inactive wasp nests, treat the garage, and treat the lanai or pool cage with the FlowZone exterior mix.',
      '- **B&G 1-gal sprayer (general pest stops):** Interior crack-and-crevice treatments and exterior mud daubers (overhead yellowjacket voids follow the Bee & Wasp Control Protocol).',
      '- **Atticus Antapex WSG (formerly Alpine WSG):** On general pest stops, use for interior crack-and-crevice and exterior mud daubers only (never as an exterior perimeter spray; overhead yellowjacket voids follow the Bee & Wasp Control Protocol).',
      '- **Granules:** Skip broadcast granules on a normal recurring pest stop (landscape-bed WDG or granular bait is targeted non-routine baiting only).',
      '- **Approved same-active generics (log under catalog name):** Taurus SC (or Navigator SC), LESCO 90/10 Nonionic Surfactant (or Surf-AC 910), Atticus Antapex WSG, Advion Evolution Cockroach Gel Bait (or Atticus Savitri Cockroach Gel Bait).',
      '',
      '## 2. Interior, Nobody Home, Locked Gate, and Loose Dog',
      '- **Inside (customer home):** Inspect kitchens, bathrooms, door and window frames, entry points, and any area the homeowner points out, then apply targeted interior crack-and-crevice treatment (B&G + Atticus Antapex WSG) where pest activity, entry-point pressure, or homeowner-reported issues are found (never broadcast-spray interior baseboards).',
      '- **Nobody home:** Complete the exterior service and log the visit. Do not schedule a return trip for interior treatment unless the customer contacts the office.',
      '- **Locked gate or loose dog:** Treat all accessible areas, document the locked gate or dog on the stop record, and move on. No automatic return trip.',
      '- **Customer re-entry wording:** Never state fixed drying minutes or make blanket product safety claims. Tell the customer to keep people and pets off treated areas until fully dry, and allow 1 to 2 weeks for residual control to settle.',
      '',
      '## 3. Taurus SC Yearly Cap, Ant Trails, and Callbacks',
      '- **Taurus SC rate-dependent yearly limit:** Mix at 0.03% (0.4 fl oz per gal; 1.6 fl oz per 4-gal FlowZone), capped at 4 applications per calendar year with no prior 0.06% treatments, 2 at 0.03% after one 0.06% treatment, and 0 after two 0.06% treatments. Follow the job-card counter eligibility decision — when ineligible, skip Taurus SC on the foundation band and apply the Crosscheck perimeter band only (except at homes with Trelona termite bait stations: NEVER spray Crosscheck over or around bait stations).',
      '- **Active ant trails and bait zones:** Never spray repellent pyrethroids (Crosscheck) over active ant trails or German cockroach gel bait placements. Keep gel bait off sprayed surfaces and never spray any liquid (including Antapex WSG or Tekko Pro) over gel bait — apply non-repellent Antapex WSG (interior crack-and-crevice only, never an exterior perimeter spray) and gel bait in separate spots.',
      '- **Callback with live activity:** After the 1-to-2-week settling window, inspect for entry points and moisture first, then rotate the active ingredient class rather than repeating the same repellent spray.',
      '- **Closeout logging:** Always log every product applied before completing the stop. If a stop is inspection-only with zero chemical use, confirm "None used" on closeout.',
      '',
      '## 4. Cockroach Species Split & Two-Visit Rule',
      '- **Species check first:** German cockroaches live indoors (kitchens, baths, cabinet hinges, appliance motors, plumbing voids) and require gel bait, Tekko Pro IGR, non-repellent crack-and-crevice treatment, monitors, and sanitation notes. American, Smokybrown, and Palmetto bugs are exterior perimeter and moisture pests; do not treat them like an indoor German roach cleanout.',
      '- **Two visits included:** Every cockroach treatment (including German roach) includes 2 visits (Visit 1 cleanout plus Visit 2 follow-up in 10 to 14 days).',
      '- **Growth regulator timing:** Apply Tekko Pro IGR on Visit 1 only (label residual covers up to 6 months on roach nymphs). Do not re-apply IGR on Visit 2; judge Visit 2 by monitor counts and live sightings.',
      '- **Vehicle German roach rules (check booked service first):** Remove food, trash, child seats, pet items, and floor mats and vacuum first. Never place gel bait on the dash, inside vents, or in direct sun (turns liquid above 120 F). Never spray Tekko Pro or Antapex on wiring, switches, screens, or electrical parts; do not wet carpet or seats; keep doors open until fully dry. On a **Vehicle Roach Add-On** (rider on a home German roach job), use gel bait and Tekko Pro IGR only — NO non-repellent Antapex spray in the vehicle. Light Antapex WSG in cracks/seams is allowed only on a standalone vehicle roach treatment.',
      '',
      '## 5. Escalate / Hand Off to Adam or the Office',
      '- **Stays with Adam:** Aggressive Colony stinging-insect jobs, first rodent visits and rodent inspections, rodent exclusion/sealing, lawn care, tree and shrub care, and Arborjet palm injections.',
      '- **Honey bee swarms or wall colonies (FL R. 5E-14.151):** Do not treat on a recurring pest stop and never claim Waves does live relocation. Hand off to Adam or the office for Bee & Wasp D14 triage: offer the FDACS-registered beekeeper list (fdacs.gov) vs Waves eradication only when all 4 rules hold (at/below single-story eave, Waves can open/close cavity, no power line within reach, and customer accepts mandatory 48 h+ comb removal).',
    ].join('\n'),
  },
  {
    path: 'protocols/termite-wdo-field-judgment-rules.md',
    slug: 'termite-wdo-field-judgment-rules',
    title: 'Termite & WDO — Field Judgment Rules',
    category: 'protocols',
    summary: 'WDO FDACS-13645 vs member annual termite inspection, strict no-verbal-guarantee rule, Trelona bait vs liquid trenching, Crosscheck ban over stations, and pre-slab compliance.',
    tags: ['termite', 'wdo', 'trelona', 'termidor', 'taurus', 'preslab', 'fdacs', 'field-rules', 'protocols'],
    content: [
      '# Termite & WDO — Field Judgment Rules',
      '',
      'Compliance-sensitive field judgment rules for termite inspections, WDO reports, Trelona bait monitoring, liquid trenching, foam, Bora-Care, and pre-slab pretreatments.',
      '',
      '## 1. WDO Inspection vs Member Annual Termite Inspection',
      '- **Real-estate WDO inspection (Florida Form FDACS-13645):** Always a paid standalone inspection, never free for WaveGuard members. Covers visible, accessible areas only. Document swarmers, wings, mud tubes, damaged wood, conducive conditions, prior treatment evidence, and inaccessible areas. The signed report goes out once complete and paid.',
      '- **WaveGuard member annual termite inspection:** A separate member inspection perk, not a real-estate FDACS-13645 WDO report.',
      '- **Do not promise free inspections:** Never promise a generic "free attic inspection" or "free WDO inspection."',
      '',
      '## 2. Guarantee, Warranty & Quoting Boundaries (Strict)',
      '- **No verbal guarantees:** Never verbally promise a termite guarantee, retreatment warranty, or damage repair bond on site.',
      '- **Written agreement controls:** One-time liquid trenching, spot foam, Bora-Care, and inspections carry no guarantee unless the customer signed and purchased a specific written bond or renewal option. Termite bait annual monitoring runs under a signed retreatment-only agreement sent by the office.',
      '- **Office reviews all termite quotes:** Gather measurements, photos, linear footage, concrete percentage, and access notes in the field, then let the office review and send the quote and written agreement.',
      '',
      '## 3. Trelona Bait Stations vs Liquid Trenching',
      '- **Prevention primary:** Waves-owned Trelona ATBS stations are primary for subterranean termite prevention. Annual monitoring plans receive 1 standalone full annual station inspection plus 1 quick station check during a bundled pest visit.',
      '- **Active feeding on bait stations:** Follow the EPA label and schedule 60-to-90-day rechecks until colony feeding stops; document every active station and cartridge replacement.',
      '- **Active subterranean infestation:** Liquid perimeter trench-and-rod (Termidor SC or work-order Taurus SC at 0.06%, never weaker than 0.8 fl oz per gal, 4 gal per 10 linear ft per foot of depth) is primary for active structural infestations.',
      '- **CRITICAL Trelona + general pest rule:** At any home with Trelona bait stations, NEVER spray repellent LESCO Crosscheck Plus over or around bait stations during general pest visits. Repellent sprays drive termites away from the bait.',
      '',
      '## 4. Product Substitutions, Paperwork & Setbacks',
      '- **Approved structural generics (log under catalog name):** Taurus SC (or Navigator SC); Dominion 2L (or Imidacloprid 2F Select T/I with structural label). NEVER use turf/ornamental-only LESCO Bandit 2F on a termite job.',
      '- **Consumer notice first:** Verify the signed Florida consumer notice (FDACS-13692) and required disclosures before starting treatment, and post any required treatment notice on site.',
      '- **Water & soil setbacks:** Follow label setbacks from wells, cisterns, French drains, ponds, and storm drains. Never apply liquid termiticide to rain-saturated soil, standing water, or disturbed gravel.',
      '- **Diagram required:** Record treated linear footage, trench depth to top of footing, drill points, inaccessible areas, product, EPA number, and total gallons applied on the job record.',
      '',
      '## 5. Pre-Slab Compliance & Escalations',
      '- **Pre-slab / new construction (FL s. 482.0815):** Verify FDACS written pretreatment notice filing and confirm the product is on the current FDACS approved new-construction termiticide list before spraying. Never substitute a lawn bifenthrin product. Remind the builder not to disturb treated fill before pouring and to schedule the final exterior perimeter grade treatment right after final grading.',
      '- **Escalate to the office immediately:** Positive WDO findings, active structural wood damage, properties with over 60% concrete perimeter requiring slab drilling, or any drywood/formosan identification uncertainty (take clear close-up photos of swarmers, wings, or pellets).',
    ].join('\n'),
  },
  {
    path: 'protocols/mosquito-field-judgment-rules.md',
    slug: 'mosquito-field-judgment-rules',
    title: 'Mosquito & Misting — Field Judgment Rules',
    category: 'protocols',
    summary: 'Dump-and-drain first, 25 ft water / 10 ft storm-drain buffers, wet-season 1 PM cutoff, 9x/12x cadence, callback label intervals, and misting system escalation rules.',
    tags: ['mosquito', 'misting', 'polyzone', 'tekko', 'bti', 'pollinators', 'field-rules', 'protocols'],
    content: [
      '# Mosquito & Misting — Field Judgment Rules',
      '',
      'Owner-approved field judgment rules for mosquito barrier programs, one-time event sprays, callbacks, larvicide checks, and automatic misting systems.',
      '',
      '## 1. Barrier Visit Order & Tank Rules',
      '- **Source reduction first:** Walk the yard, count containers holding water and containers with larvae, then dump, drain, or cover saucers, buckets, toys, tarps, gutters, and bromeliads.',
      '- **Larvicide only undumpable water:** Apply Summit Bti dunks (1 dunk per 100 sq ft of water surface, 30-day control) only to standing water that cannot be dumped. NEVER treat an HOA or CDD retention pond.',
      '- **Standard barrier tank:** Suspend PolyZone (1.1 fl oz per gal, 1 gal per 1,500 sq ft; up to 1.5 fl oz per 1,000 sq ft on Visit 1 or heavy pressure) plus Tekko Pro IGR (1 fl oz per gal) via mist blower or 4-gal backpack, ground up to 10 ft on leaf undersides, shaded shrubs, under decks, lanai base, and fence lines.',
      '- **Backup & bans:** If out of Suspend PolyZone, use LESCO Crosscheck Plus (bifenthrin). Never use thermal foggers, ULV, or space sprays. Never apply Demand CS or Cyzmic CS to residential lawns or turf.',
      '- **Required Florida notice sign:** Post the Florida lawn/ornamental pesticide notice sign (FL s. 482.2265) at a conspicuous entry point after every landscape mosquito application.',
      '',
      '## 2. Water, Pollinator, Tree & Shrub, and Weather Buffers',
      '- **Water setbacks (non-negotiable):** Stay at least 25 ft back from lakes, ponds, retention ponds, and canals, and at least 10 ft back from storm drains. Inside that buffer, use dump-and-drain and Bti only.',
      '- **No-spray targets:** Never spray open blooms or flowering plants, vegetable gardens, open sunny turf, pool decks, walkways, or paving.',
      '- **Homes also on Tree & Shrub care:** Keep mosquito barrier to at most monthly on low shaded foliage only. Never spray blooming plants, sago, ficus, camellia, holly, or magnolia.',
      '- **Rain & wind cutoff:** Do not spray in rain or when wind exceeds 15 mph (PolyZone label). During Florida wet season, run mosquito stops before about 1 PM to beat afternoon storms.',
      '',
      '## 3. Schedule Truth, Winter Rule, Events & Callbacks',
      '- **Service cadence:** Waves runs 9x seasonal (March through November) or 12x monthly (all year; December through February apply barrier only when adult mosquitoes are present). Never tell customers Waves sprays "every 21 days."',
      '- **Callback judgment call:** Ask where and when bites happen, walk the yard, and eliminate breeding containers first. On a Mosquito Callback card, hold BOTH Suspend PolyZone and Tekko Pro until day 21 (do not re-apply PolyZone or Tekko Pro before day 21; Tekko Pro label outdoor minimum is 14 days). Before day 21, apply low-rate LESCO Crosscheck Plus to shaded resting sites ONLY when adult mosquitoes are resting at the target site (never on a bite report alone; no Crosscheck repeat inside 7 days), plus source reduction and Bti.',
      '- **One-time event visits:** Treat 24 to 72 hours before the event on shaded shrubs, hedges, and beds around seating areas only (off paving and pool decks). Never promise a fixed duration of control.',
      '- **No disease claims & no fixed dry times:** Never claim mosquito treatments or misting systems prevent disease. Tell customers to keep people and pets off treated yard areas until fully dry and to tip standing water between visits.',
      '',
      '## 4. Automatic Misting Systems — Field Rules & Escalations',
      '- **Locked reservoir & logging:** Keep the cabinet locked at all times; only Waves licensed technicians refill or adjust solution. Log product, EPA registration number (or 25(b)), amount, and date on every refill.',
      '- **Nozzle aim & quarterly clean:** Keep nozzles under 10 ft aimed at resting sites and AWAY from pools, ponds, canals, grills, dining areas, AC intakes, siding, painted metal, and vehicles. Pull and clean every nozzle every third monthly visit (clogged nozzles are the #1 failure).',
      '- **App & pause truth:** Customers manage schedules in the misting system\'s own app (not the Waves customer app). Systems must pause below 50 F (and for rain, fog, or wind over 10 mph): verify the installed controller\'s cold-weather pause setting on site, do not promise automatic shutoff or a weather sensor unless verified/installed on that unit, and pause manually when automatic protection is unavailable. Pause all systems before a named storm and inspect before resuming.',
      '- **Same-day escalations:** Neighbor drift complaint -> stop that zone and re-aim before the next cycle. Siding or vehicle staining -> pause the zone, photograph it, and notify the office. Any exposure report (person, pet, fish kill, or bee kill) -> pause the entire system immediately and call Adam the same day.',
    ].join('\n'),
  },
];

function countWords(text) {
  const trimmed = String(text || '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

async function runUp(trx) {
  if (!(await trx.schema.hasTable('knowledge_base'))) return;
  const hasEmbeddings = await trx.schema.hasTable('knowledge_embeddings');
  const hasAudit = await trx.schema.hasTable('audit_log');
  const now = new Date();

  for (const article of ARTICLES) {
    const existing = await trx('knowledge_base')
      .where((qb) => qb.where('path', article.path).orWhere('slug', article.slug))
      .orderBy('id', 'asc')
      .forUpdate()
      .first();
    if (existing) continue;

    const [inserted] = await trx('knowledge_base').insert({
      path: article.path,
      slug: article.slug,
      title: article.title,
      category: article.category,
      summary: article.summary,
      content: article.content,
      tags: JSON.stringify(article.tags),
      word_count: countWords(article.content),
      source: 'manual',
      confidence: 'high',
      status: 'active',
      active: true,
      visible_to_techs: true,
      last_verified_at: now,
      verified_by: 'owner-approved',
      metadata: JSON.stringify({ originalSeedMigration: MIGRATION }),
      created_at: now,
      updated_at: now,
    }).returning('id');

    if (hasEmbeddings) {
      await trx('knowledge_embeddings').where({ source: 'kb', source_id: article.slug }).del();
    }
    if (hasAudit) {
      const { recordAuditEvent } = require('../../services/audit-log');
      await recordAuditEvent({
        actor_type: 'system',
        action: AUDIT_ACTION,
        resource_type: 'knowledge_base',
        resource_id: String(inserted?.id || article.slug),
        metadata: { migration: MIGRATION, path: article.path, slug: article.slug },
        critical: true,
        trx,
      });
    }
  }
}

exports.up = (knex) => (knex.isTransaction ? runUp(knex) : knex.transaction(runUp));

// Documented non-destructive no-op (`waves-db` rule): rolling back must never
// delete KB articles an administrator may have subsequently edited. Audit rows
// retain full provenance.
exports.down = async function down() {};

exports._MIGRATION = MIGRATION;
exports._ARTICLES = ARTICLES;
exports._AUDIT_ACTION = AUDIT_ACTION;
