const { provenFindingRows } = require('./finding-provenance');
const crypto = require('crypto');
const db = require('../../models/db');
const { validateCustomerCopy } = require('./customer-copy-forbidden');
const { customerVisiblePressureIndex } = require('../pest-pressure/display');
const { resolveLabel } = require('../pest-pressure/label');
const { DEFAULT_CONFIG } = require('../pest-pressure/config');
const { detectServiceLine } = require('./service-line-configs');
const { buildRainOutlookLine } = require('./pest-rain-outlook');

// Legacy service_records rows can have a null service_line while
// service_type still identifies a lawn visit — defaulting them to 'pest'
// would keep pest-only copy on permanent lawn report links (codex P2 r17).
function resolveServiceLine(record = {}) {
  return record.service_line || detectServiceLine(record.service_type) || 'pest';
}

const PROMPT_VERSION = 'service_report_premium_experience_v1';

const SEVERITY_RANK = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

const PEST_DOSSIERS = {
  ghost_ant: {
    label: 'Ghost ant',
    whyItMatters: 'Ghost ants often trail from mulch beds toward small gaps, door sweeps, and entry points.',
    customerFriendlyBehavior: 'They can appear in small trails and may follow edges or protected paths.',
  },
  ant: {
    label: 'Ant',
    whyItMatters: 'Ant activity often follows protected edges, moisture, mulch contact, or small entry gaps.',
    customerFriendlyBehavior: 'Light trailing can still appear around exterior edges after treatment.',
  },
  american_roach: {
    label: 'American roach',
    whyItMatters: 'American roaches are commonly associated with moisture, drains, landscape beds, and exterior harborage.',
    customerFriendlyBehavior: 'They are often managed by reducing exterior conditions that support activity.',
  },
  german_roach: {
    label: 'German roach',
    whyItMatters: 'German roach activity needs targeted monitoring because it is usually tied to interior food and moisture sources.',
    customerFriendlyBehavior: 'Follow-up and sanitation details matter when this pest is documented.',
  },
  spider: {
    label: 'Spider',
    whyItMatters: 'Spider activity often follows insect pressure, webs, lights, and protected exterior corners.',
    customerFriendlyBehavior: 'Web removal and exterior treatment help reduce recurring activity.',
  },
};

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function formatEnumLabel(value) {
  const key = normalizeKey(value);
  const special = {
    ghost_ant: 'ghost ants',
    american_roach: 'American roaches',
    german_roach: 'German roaches',
    fire_ant: 'fire ants',
    spider: 'spiders',
    perimeter_spray: 'Perimeter spray',
    bait_placement: 'Bait placement',
    spot_treatment: 'Spot treatment',
    pin_stream: 'Pin stream',
    broadcast_spray: 'Broadcast spray',
    granular_broadcast: 'Granular broadcast',
    fog_ulv: 'ULV fog',
  };
  if (special[key]) return special[key];
  return key.split('_').filter(Boolean).map((word, index) => (
    index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word
  )).join(' ');
}

function severityRank(value) {
  return SEVERITY_RANK[normalizeKey(value)] || 0;
}

function compareFindingPriority(a, b) {
  const severityDelta = severityRank(b.severity) - severityRank(a.severity);
  if (severityDelta) return severityDelta;
  const categoryRank = {
    conducive_condition: 4,
    pest_activity: 3,
    damage: 2,
    observation: 1,
    no_activity: 0,
  };
  return (categoryRank[normalizeKey(b.category)] || 0) - (categoryRank[normalizeKey(a.category)] || 0);
}

function applicationMethod(product = {}, serviceLine = 'pest') {
  const raw = normalizeKey(product.application_method || product.method);
  if (raw && raw !== 'null') return raw;
  const category = normalizeKey(product.product_category);
  const name = normalizeKey(product.product_name);
  if (category.includes('bait') || name.includes('bait') || name.includes('gel')) return 'bait_placement';
  if (category.includes('fert') || category.includes('granular')) return 'granular_broadcast';
  if (serviceLine === 'mosquito') return 'fog_ulv';
  if (serviceLine === 'lawn') return category.includes('herb') ? 'spot_treatment' : 'broadcast_spray';
  if (serviceLine === 'palm' || serviceLine === 'tree_shrub') return 'foliar_spray';
  return 'perimeter_spray';
}

function normalizeApplication(product = {}, record = {}) {
  const method = applicationMethod(product, resolveServiceLine(record));
  return {
    id: product.id,
    productName: cleanText(product.product_name) || 'Product application',
    method,
    methodLabel: formatEnumLabel(method),
    zoneIds: parseJsonArray(product.zone_ids).map(String),
    area: cleanText(product.application_area || product.area),
    targets: parseJsonArray(product.targets).map(normalizeKey).filter(Boolean),
    activeIngredient: cleanText(product.active_ingredient),
    epaReg: cleanText(product.epa_reg_number || product.epa_reg),
  };
}

function normalizeFinding(finding = {}) {
  return {
    id: finding.id,
    serviceRecordId: finding.service_record_id,
    zoneId: finding.zone_id,
    category: normalizeKey(finding.category),
    severity: normalizeKey(finding.severity) || 'info',
    title: cleanText(finding.title),
    detail: cleanText(finding.detail),
    recommendation: cleanText(finding.recommendation),
  };
}

async function loadPremiumRows(record, knex = db) {
  if (!record?.id) return { findings: [], applications: [], zones: [], visitRows: [], pressureScoreRow: null };
  const [findings, products, zones, visitRows, pressureScoreRow] = await Promise.all([
    knex('service_findings')
      .where({ service_record_id: record.id })
      .select('id', 'service_record_id', 'category', 'severity', 'title', 'detail', 'recommendation', 'zone_id')
      .catch(() => []),
    knex('service_products')
      .where({ service_record_id: record.id })
      .catch(() => []),
    knex('property_zones')
      .where({ customer_id: record.customer_id, is_active: true })
      .select('id', 'letter', 'label', 'category')
      .catch(() => []),
    knex('service_records')
      .where({ customer_id: record.customer_id, status: 'completed' })
      .where(function sameServiceLine() {
        if (record.service_line) this.where({ service_line: record.service_line });
        else this.where({ service_type: record.service_type });
      })
      .select('id', 'pressure_index')
      .catch(() => []),
    // The report's own persisted label, so the Pressure row matches the
    // gauge even when the labels were edited in Settings.
    knex('pest_pressure_scores')
      .where({ service_record_id: record.id })
      .first('displayed_score', 'label_name', 'is_overridden', 'config_snapshot')
      .catch(() => null),
  ]);

  return {
    // Only the rows a customer may see (finding-provenance.js): a bare title
    // can be a line of the raw technician note.
    findings: provenFindingRows(findings, record.structured_notes).map(normalizeFinding),
    applications: products.map((product) => normalizeApplication(product, record)),
    zones: zones.map((zone) => ({
      id: String(zone.id),
      letter: cleanText(zone.letter),
      label: cleanText(zone.label),
      category: normalizeKey(zone.category),
    })),
    visitRows,
    pressureScoreRow: pressureScoreRow || null,
  };
}

function sourceBacked(text, sourceKeys) {
  return { text: cleanText(text), sourceKeys: sourceKeys.filter(Boolean) };
}

function highestPriorityRecommendation(findings = []) {
  return [...findings]
    .filter((finding) => finding.recommendation)
    .sort(compareFindingPriority)[0] || null;
}

function buildPrimaryMoveContext({ findings = [] } = {}) {
  const finding = highestPriorityRecommendation(findings);
  if (!finding) return undefined;
  return {
    title: finding.recommendation,
    why: finding.detail || finding.title,
    impact: finding.category === 'conducive_condition'
      ? 'This helps remove a condition that can support recurring activity.'
      : 'This helps reduce recurring activity at the documented service area.',
    sourceKeys: [`finding:${finding.id}`],
    findingId: finding.id,
    status: 'open',
    dueLabel: 'Before next service',
  };
}

function buildAiSummaryPersonalityContext({
  aiSummary,
  pressureTrend,
  primaryMove,
  findings = [],
  applications = [],
  serviceLine = 'pest',
  now = new Date(),
} = {}) {
  const inputHash = sha256(stableStringify({
    aiSummary,
    pressureTrend,
    primaryMove,
    serviceLine,
    findings: findings.map((finding) => ({
      id: finding.id,
      title: finding.title,
      detail: finding.detail,
      recommendation: finding.recommendation,
    })),
    applications: applications.map((app) => ({
      id: app.id,
      productName: app.productName,
      method: app.method,
      targets: app.targets,
    })),
  }));

  const mainFinding = [...findings].sort(compareFindingPriority)[0];
  const pressureLine = pressureTrend?.customerSummary || 'Service is complete.';
  // Dedupe methods (mirrors applicationSummary in ai-summary.js) — two products
  // sharing broadcast_spray must not read "broadcast spray and broadcast spray".
  const treatedMethods = [...new Set(applications.map((app) => app.methodLabel.toLowerCase()).filter(Boolean))];
  const treatedLine = applications.length
    ? `We completed ${treatedMethods.slice(0, 2).join(' and ')} for this visit.`
    : 'We documented today’s service and recommendations.';
  const punctuated = (text) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
  const findingLine = mainFinding
    ? punctuated(`${mainFinding.title}${mainFinding.detail ? `. ${mainFinding.detail}` : ''}`)
    : (serviceLine === 'lawn'
      ? 'Routine lawn care was completed today.'
      : 'No material pest activity was documented today.');
  const moveLine = primaryMove?.title || 'Keep an eye on the areas documented in this report.';

  const variants = {
    straight: {
      mode: 'straight',
      headline: aiSummary?.headline || `Service is complete. ${pressureLine}`,
      body: aiSummary?.body || [findingLine, treatedLine].join(' '),
      bullets: [
        sourceBacked(pressureLine, ['pressure_trend']),
        primaryMove ? sourceBacked(`Recommended next step: ${primaryMove.title}`, primaryMove.sourceKeys) : null,
      ].filter(Boolean),
    },
    simple: {
      mode: 'simple',
      headline: pressureTrend?.direction === 'down'
        ? 'Good news: pressure is down.'
        : 'Today’s service is wrapped.',
      body: `${findingLine} ${treatedLine}`,
      bullets: [
        // "Lower pressure is better" is pest-pressure framing — meaningless on
        // lawn reports, which have no pressure gauge.
        serviceLine === 'lawn' ? null : sourceBacked('Lower pressure is better.', ['pressure_trend']),
        primaryMove ? sourceBacked(moveLine, primaryMove.sourceKeys) : null,
      ].filter(Boolean),
    },
    unfiltered: {
      mode: 'unfiltered',
      headline: primaryMove
        ? 'Here is the straight shot.'
        : 'Nothing dramatic today.',
      body: primaryMove
        ? unfilteredBody(primaryMove, mainFinding)
        : 'The report is clean: keep watching the documented areas and text Waves if activity changes.',
      bullets: [
        primaryMove ? sourceBacked(moveLine, primaryMove.sourceKeys) : sourceBacked(pressureLine, ['pressure_trend']),
      ],
    },
  };

  for (const variant of Object.values(variants)) {
    const combined = [
      variant.headline,
      variant.body,
      ...variant.bullets.map((bullet) => bullet.text),
    ].join(' ');
    if (!validateCustomerCopy(combined)) {
      variant.headline = variants.straight.headline;
      variant.body = variants.straight.body;
      variant.bullets = variants.straight.bullets;
    }
  }

  return {
    defaultMode: 'straight',
    variants,
    generatedAt: now.toISOString(),
    inputHash,
    promptVersion: PROMPT_VERSION,
    generationMode: 'deterministic_fallback',
  };
}

function unfilteredBody(primaryMove, finding) {
  const text = `${primaryMove.title} ${finding?.title || ''} ${finding?.detail || ''}`.toLowerCase();
  if (text.includes('mulch')) {
    return 'The mulch is still helping activity reach the entry. Pull it back and the front door gets easier to protect.';
  }
  if (text.includes('moisture') || text.includes('water')) {
    return 'Moisture keeps pressure hanging around. Drying that area down gives the treatment plan a better shot.';
  }
  if (text.includes('gap') || text.includes('door')) {
    return 'That entry gap is doing you no favors. Closing it makes this spot easier to control.';
  }
  return `${primaryMove.title} This is the one move that gives today’s treatment more help between visits.`;
}

// The persisted label only describes the number it was calculated for; a
// pressure that differs from that row's displayed score (or no row at all)
// falls back to the six-band default scale.
function snapshotLabels(pressureScoreRow) {
  let snapshot = pressureScoreRow?.config_snapshot;
  if (typeof snapshot === 'string') {
    try { snapshot = JSON.parse(snapshot); } catch { snapshot = null; }
  }
  return Array.isArray(snapshot?.labels) && snapshot.labels.length ? snapshot.labels : null;
}

function pressureLabelName(pressure, pressureScoreRow) {
  const stored = pressureScoreRow?.displayed_score;
  // An admin override changes displayed_score but not label_name, so an
  // overridden row's stored label describes a different number.
  if (pressureScoreRow?.label_name && !pressureScoreRow.is_overridden
    && stored != null && Number(stored) === Number(pressure)) {
    return pressureScoreRow.label_name;
  }
  // Otherwise resolve against the label set the score was calculated with
  // (a customized scale stays customized), then the six-band default.
  return resolveLabel(pressure, snapshotLabels(pressureScoreRow) || DEFAULT_CONFIG.labels)?.name || 'Tracking';
}

function buildPropertyDefenseStatusContext({ record, findings = [], applications = [], zones = [], pressureTrend, pressureScoreRow = null } = {}) {
  const pressure = pressureTrend?.current?.pressureIndex ?? customerVisiblePressureIndex(record?.pressure_index);
  const activeMethods = new Set(applications.map((app) => app.method));
  const textByZone = new Map(zones.map((zone) => [zone.id, `${zone.letter} ${zone.label}`.toLowerCase()]));
  // A "no activity" finding records that nothing was found (completion
  // writes one on a clean visit): it is never documented activity, in the
  // area rows or the summary (GitHub Codex P1 on 4cc22e648b). It still says
  // an area exists, so presence (lanai, pool) reads every finding.
  const activityFindings = findings.filter((finding) => finding.category !== 'no_activity');
  const textOfFinding = (finding) => `${finding.title} ${finding.detail} ${textByZone.get(String(finding.zoneId)) || ''}`.toLowerCase();
  const findingText = activityFindings.map(textOfFinding);
  const anyFindingText = findings.map(textOfFinding);
  const hasFrontEntry = findingText.some((text) => text.includes('front') || text.includes('entry') || text.includes('threshold'));
  const hasLanaiActivity = findingText.some((text) => text.includes('lanai') && !text.includes('clear'));
  const hasPoolActivity = findingText.some((text) => text.includes('pool') && !text.includes('clear'));
  // Lanai / pool rows only render when THIS property gives us a signal they
  // exist (a zone, finding, or a recorded application AREA mentions them —
  // legacy properties may have no zone rows while today's application
  // explicitly says 'Lanai'; codex P2 #3043 r3). A templated "Pool equipment
  // pad — clear" on a home with no pool reads like someone else's report
  // (John Kelleher audit 2026-07-29).
  const appAreaText = applications
    .map((app) => `${app.applicationArea || app.application_area || ''}`.toLowerCase())
    .join(' ');
  const allZoneText = `${zones.map((zone) => `${zone.label || ''} ${zone.letter || ''}`.toLowerCase()).join(' ')} ${appAreaText}`;
  const lanaiOnProperty = hasLanaiActivity || allZoneText.includes('lanai') || allZoneText.includes('patio')
    || anyFindingText.some((text) => text.includes('lanai'));
  const poolOnProperty = hasPoolActivity || allZoneText.includes('pool')
    || anyFindingText.some((text) => text.includes('pool'));
  const highAction = findings.some((finding) => ['critical', 'high'].includes(finding.severity) && finding.recommendation);
  const anyRecommendation = findings.some((finding) => finding.recommendation);
  const lowPressure = Number.isFinite(pressure) && pressure < 2;
  const pressureLabel = Number.isFinite(pressure)
    ? `${pressureLabelName(pressure, pressureScoreRow)} · ${Number(pressure).toFixed(1)} / 5`
    : 'Tracking after more visits';

  const items = [
    {
      key: 'perimeter_shield',
      label: 'Perimeter shield',
      status: activeMethods.has('perimeter_spray') || activeMethods.has('broadcast_spray') ? 'active' : 'watched',
      detail: activeMethods.has('perimeter_spray') || activeMethods.has('broadcast_spray')
        ? 'Exterior protection was applied today.'
        : 'No perimeter application was logged today.',
      sourceKeys: applications.map((app) => `application:${app.id}`).slice(0, 3),
    },
    {
      key: 'front_entry',
      label: 'Front entry',
      status: hasFrontEntry ? 'watched' : 'clear',
      detail: hasFrontEntry ? 'Activity or a recommendation was documented near the entry.' : 'No active entry finding was documented.',
      sourceKeys: findings.filter((finding) => /front|entry|threshold/i.test(`${finding.title} ${finding.detail}`)).map((finding) => `finding:${finding.id}`),
    },
    ...(lanaiOnProperty ? [{
      key: 'lanai',
      label: 'Lanai',
      status: hasLanaiActivity ? 'watched' : 'clear',
      detail: hasLanaiActivity ? 'Lanai activity was documented.' : 'No lanai activity was documented.',
      sourceKeys: findings.filter((finding) => /lanai/i.test(`${finding.title} ${finding.detail}`)).map((finding) => `finding:${finding.id}`),
    }] : []),
    ...(poolOnProperty ? [{
      key: 'pool_equipment_pad',
      label: 'Pool equipment pad',
      status: hasPoolActivity ? 'watched' : 'clear',
      detail: hasPoolActivity ? 'Pool equipment area activity was documented.' : 'No pool equipment pad activity was documented.',
      sourceKeys: findings.filter((finding) => /pool/i.test(`${finding.title} ${finding.detail}`)).map((finding) => `finding:${finding.id}`),
    }] : []),
    {
      key: 'pressure',
      label: 'Pressure',
      status: lowPressure ? 'active' : 'watched',
      detail: pressureLabel,
      sourceKeys: ['pressure_trend'],
    },
  ];

  const overallLabel = highAction
    ? 'action_required'
    : anyRecommendation
      ? 'needs_attention'
      : lowPressure
        ? 'strong'
        : 'watch';

  return {
    overallLabel,
    summary: overallLabel === 'strong'
      ? 'Your property is in a strong position after this visit.'
      : overallLabel === 'needs_attention'
        ? 'One customer action would help strengthen the service plan.'
        : overallLabel === 'action_required'
          ? 'One recommendation needs attention to reduce recurring activity.'
          // With nothing documented this visit, the summary never claims a
          // treated "documented activity" (owner report review 2026-10-03).
          : activityFindings.length
            ? (applications.length
              ? 'We treated the documented activity today and are tracking those areas between visits — the breakdown below shows exactly what we’re watching.'
              : 'We’re tracking the documented areas between visits — the breakdown below shows exactly what we’re watching.')
            : (applications.length
              ? 'We treated your property today and are watching activity levels between visits — the breakdown below shows what we’re tracking.'
              : 'We’re watching activity levels between visits — the breakdown below shows what we’re tracking.'),
    items,
  };
}

function pestKeysFromRows(findings = [], applications = []) {
  const found = new Set();
  for (const app of applications) {
    for (const target of app.targets || []) {
      const key = normalizeKey(target);
      if (PEST_DOSSIERS[key]) found.add(key);
      if (key.includes('ant')) found.add(key.includes('ghost') ? 'ghost_ant' : 'ant');
      if (key.includes('roach')) found.add(key.includes('german') ? 'german_roach' : 'american_roach');
      if (key.includes('spider')) found.add('spider');
    }
  }
  for (const finding of findings) {
    const text = `${finding.title} ${finding.detail}`.toLowerCase();
    // WORD match, not substring — "plant debris", "significant" and
    // "important" all contain 'ant' (codex P2 #3043 r3).
    if (/\bghost ants?\b/.test(text)) found.add('ghost_ant');
    else if (/\bants?\b/.test(text)) found.add('ant');
    if (text.includes('american roach') || text.includes('palmetto')) found.add('american_roach');
    if (text.includes('german roach')) found.add('german_roach');
    if (/\bspiders?\b/.test(text)) found.add('spider');
  }
  // The generic 'ant' card next to 'ghost_ant' is a near-duplicate when both
  // came only from a product's TARGET list (one application tagged for several
  // ant species). But a distinct generic-ant FINDING (e.g. a fire-ant mound)
  // is its own evidence — collapsing it would fold that finding into the
  // ghost-ant card and mislabel it (codex P2 #3043 r2). Collapse only when no
  // non-ghost ant finding exists (word-matched, r3).
  const hasNonGhostAntFinding = findings.some((finding) => {
    const text = `${finding.title} ${finding.detail}`.toLowerCase();
    return /\bants?\b/.test(text) && !/\bghost ants?\b/.test(text);
  });
  if (found.has('ghost_ant') && !hasNonGhostAntFinding) found.delete('ant');
  return [...found].filter((key) => PEST_DOSSIERS[key]).slice(0, 3);
}

function buildBugFilesContext({ findings = [], applications = [], zones = [], primaryMove } = {}) {
  const zoneById = new Map(zones.map((zone) => [zone.id, zone]));
  return pestKeysFromRows(findings, applications).map((pestKey) => {
    const dossier = PEST_DOSSIERS[pestKey];
    const relatedFindings = findings.filter((finding) => {
      const raw = `${finding.title} ${finding.detail}`.toLowerCase();
      const text = normalizeKey(raw);
      // Species-aware WORD matching — the old substring test related any
      // finding containing 'ant' (incl. "plant debris") to every ant dossier
      // and could label an unrelated finding as this pest's location
      // (codex P2 #3043 r3).
      if (text.includes(pestKey)) return true;
      if (pestKey === 'ghost_ant') return /\bghost ants?\b/.test(raw);
      if (pestKey === 'ant') return /\bants?\b/.test(raw) && !/\bghost ants?\b/.test(raw);
      if (pestKey.includes('roach')) return /\broach(es)?\b|\bpalmetto\b/.test(raw);
      return false;
    });
    const relatedApps = applications.filter((app) => (
      (app.targets || []).some((target) => target === pestKey || (pestKey.includes('ant') && target.includes('ant')))
    ));
    const firstFinding = relatedFindings[0];
    const zone = firstFinding?.zoneId ? zoneById.get(String(firstFinding.zoneId)) : null;
    // "Where seen" is a SIGHTING claim — it renders only when a real finding
    // backs it. Target-derived cards (no finding) used to say "Documented
    // service area", which presented what a product COVERS as something that
    // was observed (John Kelleher audit 2026-07-29; same targets-vs-found
    // rule as the lawn narrative). whatWeDid already tells the coverage story.
    const where = firstFinding
      ? (zone ? `${zone.letter} · ${zone.label}` : firstFinding.title)
      : null;

    return {
      pestKey,
      suspectLabel: dossier.label,
      likelyId: {
        label: dossier.label,
        confirmedByTech: Boolean(firstFinding),
      },
      whereSeen: where ? sourceBacked(where, [`finding:${firstFinding.id}`]) : null,
      whyItMatters: sourceBacked(dossier.whyItMatters, ['pest_dossier']),
      whatWeDid: sourceBacked(
        relatedApps.length
          ? relatedApps.map((app) => `${app.methodLabel} with ${app.productName}`).join('; ')
          : dossier.customerFriendlyBehavior,
        relatedApps.map((app) => `application:${app.id}`),
      ),
      yourMove: primaryMove ? sourceBacked(primaryMove.title, primaryMove.sourceKeys) : undefined,
      findingIds: relatedFindings.map((finding) => finding.id),
      applicationIds: relatedApps.map((app) => app.id),
      zoneIds: [...new Set(relatedFindings.map((finding) => finding.zoneId).filter(Boolean))],
    };
  });
}

function buildWhyActivityContext({ findings = [], applications = [] } = {}) {
  const hasAnt = findings.some((finding) => /ant/i.test(`${finding.title} ${finding.detail}`))
    || applications.some((app) => (app.targets || []).some((target) => target.includes('ant')));
  const baitApps = applications.filter((app) => app.method === 'bait_placement');
  if (hasAnt && baitApps.length) {
    return {
      title: 'Why you might still see ants',
      body: 'Ant bait is designed to be carried back by the colony. Seeing light activity near a baited area for a short period can be normal.',
      whenToTextUs: 'Text us if activity increases, moves indoors, or continues after the expected service window.',
      sourceKeys: baitApps.map((app) => `application:${app.id}`),
      relatedApplicationIds: baitApps.map((app) => app.id),
    };
  }
  const perimeterApps = applications.filter((app) => ['perimeter_spray', 'broadcast_spray'].includes(app.method));
  if (perimeterApps.length) {
    return {
      title: 'Why you might see light activity outside',
      body: 'Exterior treatments are applied to reduce activity around entry-prone areas. Occasional outdoor activity can still appear while the treatment band is active.',
      whenToTextUs: 'Text us if activity increases or moves inside after the re-entry window.',
      sourceKeys: perimeterApps.map((app) => `application:${app.id}`),
      relatedApplicationIds: perimeterApps.map((app) => app.id),
    };
  }
  return undefined;
}

function formatWeatherFacts(conditions = {}) {
  const temp = conditions.temp_f ?? conditions.temp;
  const humidity = conditions.humidity_pct ?? conditions.humidity;
  const wind = conditions.wind_mph ?? conditions.wind;
  const rain = conditions.rain_24h_in;
  return [
    temp != null ? `${Math.round(Number(temp))}°F` : null,
    humidity != null ? `${Math.round(Number(humidity))}% humidity` : null,
    wind != null ? `${Number(wind)} mph wind` : null,
    rain != null ? `${Number(rain).toFixed(2)} in rain` : null,
  ].filter(Boolean).join(' · ');
}

function buildWeatherCallContext({ record, applications = [] } = {}) {
  const conditions = {
    ...parseJsonObject(record?.conditions),
    ...parseJsonObject(record?.weather_data),
  };
  if (!Object.keys(conditions).length) return undefined;
  const wind = Number(conditions.wind_mph ?? conditions.wind);
  const rain = Number(conditions.rain_24h_in);
  let headline = 'Weather call';
  let body = 'Conditions were documented at application time for this service record.';
  // A body that only says the weather was written down. The rain outlook
  // takes its place (owner page 2026-10-24: it "replaces 'Wind noted… noted
  // with today's record'"); a body that states a fact keeps it in front.
  let recordOnlyBody = true;
  if (Number.isFinite(rain) && rain > 0.25) {
    // Facts only — this context sees recorded weather, not treatment
    // decisions, so it must not claim the technician changed products or
    // timing because of the rain (codex P2 #3038).
    headline = 'Recent rainfall noted.';
    body = 'Measurable rain fell in the 24 hours before this visit and is part of today’s service record.';
    recordOnlyBody = false;
  } else if (Number.isFinite(wind) && wind > 15) {
    // Facts only — this context sees recorded weather, not treatment
    // decisions, so it must not claim adjustments were made (same rule as
    // the rain branch; codex P2 #3038 flagged the invented-decision copy).
    headline = 'Wind was elevated.';
    // The wind is read when the visit is completed (application-conditions.js), not at the
    // spray itself, so the line says when it was taken: during the visit (owner 2026-10-31, D3).
    body = 'Elevated wind was recorded during the visit and noted with today’s service record.';
  } else if (Number.isFinite(wind) && wind > 10) {
    headline = 'Wind noted during service.';
    body = 'A breezy window was recorded during the service and noted with today’s record.';
  } else if ((!Number.isFinite(rain) || rain <= 0.1) && (!Number.isFinite(wind) || wind <= 10)) {
    headline = 'Good treatment window.';
    // Window-explicit: this card reads the 24-hour capture, and on lawn
    // reports it sits beside a WEEKLY rain figure — bare "low rainfall"
    // would contradict a wet week (codex P2 #3093 r7).
    body = 'Low rainfall in the 24 hours before the visit and moderate wind supported exterior application.';
    recordOnlyBody = false;
  }
  // The frozen 48-hour rain outlook, when it has something
  // supported to say, takes the place of a record-only body or follows a
  // factual one; null leaves today's card. The headline stays: it reads the
  // visit's weather, and the page's icon reads it.
  const rainOutlookLine = buildRainOutlookLine({
    outlook: parseJsonObject(record?.structured_notes).rainOutlook,
    serviceLine: resolveServiceLine(record),
    applications,
  });
  return {
    headline,
    body: rainOutlookLine ? (recordOnlyBody ? rainOutlookLine : `${body} ${rainOutlookLine}`) : body,
    factsLine: formatWeatherFacts(conditions),
    sourceLabel: cleanText(conditions.source),
    sourceKeys: ['condition'],
  };
}

function buildPressureReceiptContext({ pressureTrend, visitRows = [], findings = [], zones = [] } = {}) {
  const stats = [];
  if (pressureTrend?.points?.length >= 2 && pressureTrend.percentChange > 0 && pressureTrend.direction === 'down') {
    stats.push({
      label: 'Pressure down',
      value: `${pressureTrend.percentChange}%`,
      // Same recent-window baseline as pressure-trend.js — it's the oldest of
      // the last few visits, not the customer's first-ever reading.
      detail: 'Over your recent visits',
      sourceKeys: ['pressure_trend'],
    });
  }
  const visitCount = Math.max(visitRows.length, pressureTrend?.points?.length || 0);
  if (visitCount > 0) {
    stats.push({
      label: 'Visits completed',
      value: String(visitCount),
      sourceKeys: ['service_history'],
    });
  }
  if (zones.length) {
    stats.push({
      label: 'Zones tracked',
      value: String(zones.length),
      sourceKeys: ['property_zones'],
    });
  }
  const interiorToday = findings.some((finding) => /interior|inside|kitchen|bath|garage/i.test(`${finding.title} ${finding.detail}`));
  stats.push({
    label: 'Interior activity today',
    value: interiorToday ? 'Observed' : 'None documented',
    sourceKeys: findings.map((finding) => `finding:${finding.id}`).slice(0, 4),
  });
  if (!stats.length) return undefined;
  return {
    headline: 'Since starting WaveGuard',
    stats,
  };
}

async function buildPremiumExperienceContext({
  record,
  dynamicContext = {},
  now = new Date(),
  knex = db,
  preloadedRows = null,
} = {}) {
  if (!record?.id) return undefined;
  const rows = preloadedRows || await loadPremiumRows(record, knex);
  const primaryMove = buildPrimaryMoveContext({ findings: rows.findings });
  const aiSummaryPersonality = buildAiSummaryPersonalityContext({
    aiSummary: dynamicContext.aiSummary,
    pressureTrend: dynamicContext.pressureTrend,
    primaryMove,
    findings: rows.findings,
    applications: rows.applications,
    serviceLine: resolveServiceLine(record),
    now,
  });
  const propertyDefenseStatus = buildPropertyDefenseStatusContext({
    record,
    findings: rows.findings,
    applications: rows.applications,
    zones: rows.zones,
    pressureTrend: dynamicContext.pressureTrend,
    pressureScoreRow: rows.pressureScoreRow,
  });
  const bugFiles = buildBugFilesContext({
    findings: rows.findings,
    applications: rows.applications,
    zones: rows.zones,
    primaryMove,
  });
  const whyActivity = buildWhyActivityContext({
    findings: rows.findings,
    applications: rows.applications,
  });
  const weatherCall = buildWeatherCallContext({ record, applications: rows.applications });
  const pressureReceipt = buildPressureReceiptContext({
    pressureTrend: dynamicContext.pressureTrend,
    visitRows: rows.visitRows,
    findings: rows.findings,
    zones: rows.zones,
  });

  return {
    aiSummaryPersonality,
    bugFiles,
    propertyDefenseStatus,
    primaryMove,
    whyActivity,
    weatherCall,
    pressureReceipt,
  };
}

module.exports = {
  buildPremiumExperienceContext,
  buildAiSummaryPersonalityContext,
  buildBugFilesContext,
  loadPremiumRows,
  buildPremiumExperienceContextFromRows: ({
    record = {},
    findings = [],
    applications = [],
    zones = [],
    visitRows = [],
    pressureScoreRow = null,
    dynamicContext = {},
    now = new Date(),
  } = {}) => {
    const normalizedFindings = findings.map(normalizeFinding);
    const normalizedApplications = applications.map((app) => ({
      id: app.id,
      productName: cleanText(app.productName || app.product_name) || 'Product application',
      method: normalizeKey(app.method || app.application_method) || 'perimeter_spray',
      methodLabel: formatEnumLabel(app.method || app.application_method || 'perimeter_spray'),
      zoneIds: parseJsonArray(app.zoneIds || app.zone_ids).map(String),
      area: cleanText(app.area || app.application_area),
      targets: (Array.isArray(app.targets) ? app.targets : parseJsonArray(app.targets)).map(normalizeKey).filter(Boolean),
      activeIngredient: cleanText(app.activeIngredient || app.active_ingredient),
    }));
    const normalizedZones = zones.map((zone) => ({
      id: String(zone.id),
      letter: cleanText(zone.letter),
      label: cleanText(zone.label),
      category: normalizeKey(zone.category),
    }));
    const primaryMove = buildPrimaryMoveContext({ findings: normalizedFindings });
    return {
      aiSummaryPersonality: buildAiSummaryPersonalityContext({
        aiSummary: dynamicContext.aiSummary,
        pressureTrend: dynamicContext.pressureTrend,
        primaryMove,
        findings: normalizedFindings,
        applications: normalizedApplications,
        serviceLine: resolveServiceLine(record),
        now,
      }),
      primaryMove,
      propertyDefenseStatus: buildPropertyDefenseStatusContext({
        record,
        findings: normalizedFindings,
        applications: normalizedApplications,
        zones: normalizedZones,
        pressureTrend: dynamicContext.pressureTrend,
        pressureScoreRow,
      }),
      bugFiles: buildBugFilesContext({
        findings: normalizedFindings,
        applications: normalizedApplications,
        zones: normalizedZones,
        primaryMove,
      }),
      whyActivity: buildWhyActivityContext({
        findings: normalizedFindings,
        applications: normalizedApplications,
      }),
      weatherCall: buildWeatherCallContext({ record, applications: normalizedApplications }),
      pressureReceipt: buildPressureReceiptContext({
        pressureTrend: dynamicContext.pressureTrend,
        visitRows,
        findings: normalizedFindings,
        zones: normalizedZones,
      }),
    };
  },
  buildPrimaryMoveContext,
  buildPropertyDefenseStatusContext,
  buildWeatherCallContext,
  buildWhyActivityContext,
  formatEnumLabel,
  validateCustomerCopy,
};
