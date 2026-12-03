/**
 * Seed three technician-visible (`visible_to_techs = true`) field judgment-call
 * SOP articles in `knowledge_base` covering the core pest technician service
 * lines: General Pest & Cockroach, Termite & WDO, and Mosquito & Misting.
 *
 * Owner ruling 2026-12-02: encode recurring pest, termite, and mosquito field
 * judgment calls into Protocols and the Knowledge Base so the Tech Assistant
 * (`search_knowledge_base`) and mobile Field Reference (`/admin/today/reference`)
 * answer field questions directly from owner-approved rules.
 *
 * Safety invariants:
 *   - Runs inside a transaction and locks matching `knowledge_base` rows with
 *     `FOR UPDATE` before checking existence.
 *   - Idempotent: if an article with the same `path` or `slug` already exists,
 *     it is left untouched so human edits are never overwritten.
 *   - Zero dollar figures/prices, zero mL rates, zero banned safety claims,
 *     zero fixed drying minutes, and zero placeholder tech labels.
 *   - `down()` removes ONLY rows whose `metadata->>'seededByMigration'` matches
 *     this migration, and purges corresponding `knowledge_embeddings` chunks.
 */
const MIGRATION = '20261203033000_tech_field_judgment_kb_articles';
const AUDIT_ACTION = 'knowledge_base.seed_tech_field_rules';
const AUDIT_ACTION_DOWN = 'knowledge_base.seed_tech_field_rules_reverted';

const ARTICLES = [
  {
    path: 'protocols/pest-cockroach-field-judgment-rules.md',
    slug: 'pest-cockroach-field-judgment-rules',
    title: 'General Pest & Cockroach — Field Judgment Rules',
    category: 'protocols',
    summary: 'Stop order, FlowZone vs B&G equipment split, access calls (nobody home, locked gate, loose dog), Taurus SC 4x/year cap, cockroach 2-visit rules, and office escalations.',
    tags: ['pest', 'cockroach', 'german-roach', 'taurus', 'crosscheck', 'antapex', 'field-rules', 'protocols'],
    content: [
      '# General Pest & Cockroach — Field Judgment Rules',
      '',
      'Short, owner-approved field calls for recurring general pest, one-time pest, and cockroach visits. Follow product labels on every stop.',
      '',
      '## 1. Normal Recurring Pest Stop Order & Equipment',
      '- **Order of work:** Knock first, then walk the exterior. Inside vs outside order follows whichever the customer prefers.',
      '- **Exterior sequence:** Sweep webs and wasp nests (eaves, window frames, door frames, lanai), apply the Taurus SC foundation band (1 ft up by 1 ft out) with a FlowZone backpack, then apply LESCO Crosscheck Plus (with LESCO 90/10 Nonionic Surfactant or approved generic Surf-AC 910) as the 6 ft exterior perimeter band with a FlowZone backpack (two FlowZones, or rinse thoroughly between swaps).',
      '- **Included every stop:** Sweep webs and wasp nests, treat the garage, and treat the lanai or pool cage with the FlowZone exterior mix.',
      '- **B&G 1-gal sprayer only:** Interior crack-and-crevice treatments and exterior mud daubers.',
      '- **Atticus Antapex WSG (formerly Alpine WSG):** Interior crack-and-crevice and exterior mud daubers only. Do not use Antapex WSG as a general exterior perimeter spray.',
      '- **Granules:** Do not apply granules on a normal recurring pest stop.',
      '- **Approved same-active generics (log under catalog name):** Taurus SC (or Navigator SC), LESCO 90/10 Nonionic Surfactant (or Surf-AC 910), Atticus Antapex WSG, Advion Evolution Cockroach Gel Bait (or Atticus Savitri Cockroach Gel Bait).',
      '',
      '## 2. Interior, Nobody Home, Locked Gate, and Loose Dog',
      '- **Inside (customer home, no specific complaint):** Treat kitchen, bathrooms, door and window frames, entry points, and any area the homeowner points out.',
      '- **Nobody home:** Complete the exterior service and log the visit. Do not schedule a return trip for interior treatment unless the customer contacts the office.',
      '- **Locked gate or loose dog:** Treat all accessible areas, document the locked gate or dog on the stop record, and move on. No automatic return trip.',
      '- **Customer re-entry wording:** Never state fixed drying minutes or make blanket product safety claims. Tell the customer to keep people and pets off treated areas until fully dry, and allow 1 to 2 weeks for residual control to settle.',
      '',
      '## 3. Taurus SC Yearly Cap, Ant Trails, and Callbacks',
      '- **Taurus SC 4x/year cap:** Mix at 0.03% (0.4 fl oz per gal; 1.6 fl oz per 4-gal FlowZone), capped at 4 applications per home per calendar year. Watch the yearly counter warning on the job card. Once a home reaches 4 for the year, skip Taurus SC on the foundation band and apply the Crosscheck perimeter band only.',
      '- **Active ant trails and bait zones:** Never spray repellent pyrethroids (Crosscheck) over active ant trails or German cockroach gel bait placements. Use non-repellent Antapex WSG and gel bait.',
      '- **Callback with live activity:** After the 1-to-2-week settling window, inspect for entry points and moisture first, then rotate the active ingredient class rather than repeating the same repellent spray.',
      '- **Closeout logging:** Always log every product applied before completing the stop. If a stop is inspection-only with zero chemical use, confirm "None used" on closeout.',
      '',
      '## 4. Cockroach Species Split & Two-Visit Rule',
      '- **Species check first:** German cockroaches live indoors (kitchens, baths, cabinet hinges, appliance motors, plumbing voids) and require gel bait, Tekko Pro IGR, non-repellent crack-and-crevice treatment, monitors, and sanitation notes. American, Smokybrown, and Palmetto bugs are exterior perimeter and moisture pests; do not treat them like an indoor German roach cleanout.',
      '- **Two visits included:** Every cockroach treatment (including German roach) includes 2 visits (Visit 1 cleanout plus Visit 2 follow-up in 10 to 14 days).',
      '- **Growth regulator timing:** Apply Tekko Pro IGR on Visit 1 only (label residual covers up to 6 months on roach nymphs). Do not re-apply IGR on Visit 2; judge Visit 2 by monitor counts and live sightings.',
      '- **Vehicle German roach rules:** Remove food, trash, child seats, pet items, and floor mats and vacuum first. Never place gel bait on the dash, inside vents, or in direct sun (turns liquid above 120 F). Never spray Tekko Pro or Antapex on wiring, switches, screens, or electrical parts. Keep doors open until fully dry.',
      '',
      '## 5. Escalate / Hand Off to Adam or the Office',
      '- **Stays with Adam:** Aggressive Colony stinging-insect jobs, first rodent visits and rodent inspections, rodent exclusion/sealing, lawn care, tree and shrub care, and Arborjet palm injections.',
      '- **Honey bee wall colonies:** Do not treat or quote an inspection. Notify the office to refer the customer to a bee removal and relocation specialist.',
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
      '- **Callback judgment call:** Ask where and when bites happen, walk the yard, and eliminate breeding containers first. Label minimums: do NOT re-apply Suspend PolyZone within 21 days or Tekko Pro outdoors within 14 days. Rotate to LESCO Crosscheck Plus only when warranted and compliant with labels, or focus on source reduction and Bti.',
      '- **One-time event visits:** Treat 24 to 72 hours before the event on shaded shrubs, hedges, and beds around seating areas only (off paving and pool decks). Never promise a fixed duration of control.',
      '- **No disease claims & no fixed dry times:** Never claim mosquito treatments or misting systems prevent disease. Tell customers to keep people and pets off treated yard areas until fully dry and to tip standing water between visits.',
      '',
      '## 4. Automatic Misting Systems — Field Rules & Escalations',
      '- **Locked reservoir & logging:** Keep the cabinet locked at all times; only Waves licensed technicians refill or adjust solution. Log product, EPA registration number (or 25(b)), amount, and date on every refill.',
      '- **Nozzle aim & quarterly clean:** Keep nozzles under 10 ft aimed at resting sites and AWAY from pools, ponds, canals, grills, dining areas, AC intakes, siding, painted metal, and vehicles. Pull and clean every nozzle every third monthly visit (clogged nozzles are the #1 failure).',
      '- **App & pause truth:** Customers manage schedules in the misting system\'s own app (not the Waves customer app). Systems include automatic cold-weather pause below 50 F; do not promise a weather sensor unless one is physically installed on that unit. Pause all systems before a named storm and inspect before resuming.',
      '- **Same-day escalations:** Neighbor drift complaint -> stop that zone and re-aim before the next cycle. Siding or vehicle staining -> pause the zone, photograph it, and notify the office. Any exposure report (person, pet, fish kill, or bee kill) -> pause the entire system immediately and call Adam the same day.',
    ].join('\n'),
  },
];

function countWords(text) {
  const trimmed = String(text || '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return typeof raw === 'object' ? { ...raw } : {};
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
      metadata: JSON.stringify({ seededByMigration: MIGRATION }),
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

async function runDown(trx) {
  if (!(await trx.schema.hasTable('knowledge_base'))) return;
  const hasEmbeddings = await trx.schema.hasTable('knowledge_embeddings');
  const hasAudit = await trx.schema.hasTable('audit_log');

  for (const article of ARTICLES) {
    const rows = await trx('knowledge_base')
      .where((qb) => qb.where('path', article.path).orWhere('slug', article.slug))
      .orderBy('id', 'asc')
      .forUpdate();

    for (const row of rows) {
      const meta = parseMetadata(row.metadata);
      if (meta.seededByMigration !== MIGRATION) continue;
      await trx('knowledge_base').where({ id: row.id }).del();
      if (hasEmbeddings && row.slug) {
        await trx('knowledge_embeddings').where({ source: 'kb', source_id: row.slug }).del();
      }
      if (hasAudit) {
        const { recordAuditEvent } = require('../../services/audit-log');
        await recordAuditEvent({
          actor_type: 'system',
          action: AUDIT_ACTION_DOWN,
          resource_type: 'knowledge_base',
          resource_id: String(row.id),
          metadata: { migration: MIGRATION, path: article.path, slug: article.slug },
          critical: true,
          trx,
        });
      }
    }
  }
}

exports.up = (knex) => (knex.isTransaction ? runUp(knex) : knex.transaction(runUp));
exports.down = (knex) => (knex.isTransaction ? runDown(knex) : knex.transaction(runDown));

exports._MIGRATION = MIGRATION;
exports._ARTICLES = ARTICLES;
exports._AUDIT_ACTION = AUDIT_ACTION;
exports._AUDIT_ACTION_DOWN = AUDIT_ACTION_DOWN;
