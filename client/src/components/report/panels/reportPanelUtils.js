import { docButton } from '../../../theme-doc';

export const API_BASE = import.meta.env.VITE_API_URL || '/api';
export const SERVICE_REPORT_TIME_ZONE = 'America/New_York';
// No display floor (owner ruling 2026-09-24): a technician's 0 means no
// pests and must read 0.0, matching the Pest Pressure gauge.
export const PRESSURE_INDEX_DISPLAY_FLOOR = 0;
// ADMIN PREVIEW (/admin/report-preview/:serviceId): placeholder token
// registered in staffViewTokens for the whole page life.
export const PREVIEW_REPORT_TOKEN = 'admin-preview';
// The sprayer number's status as the report states it (owner 2026-11-27: the owner's standing number reads "Owner estimate").
export const CALIBRATION_STATUS_LABELS = { field_verified: 'Field verified', owner_estimate: 'Owner estimate' };

export const sentReportEvents = new Set();
// Tokens whose /data payload came back flagged staffViewer: trackReportEvent
// drops every event for them so staff QA never pollutes customer analytics.
export const staffViewTokens = new Set();

export function calendarDateFromDateOnlyValue(value) {
  if (!value) return null;
  const raw = String(value);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?(?:Z|\+00:00)?)?$/.exec(raw);
  if (!dateOnly) return null;
  return new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12));
}

export function formatDate(value) {
  if (!value) return '';
  const raw = String(value);
  const dateOnly = calendarDateFromDateOnlyValue(value);
  const date = dateOnly
    ? dateOnly
    : new Date(raw);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('en-US', {
    timeZone: SERVICE_REPORT_TIME_ZONE,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

// Compact axis label ("Jun 10") for the lawn trend chart. Uses the same robust
// parse + report time zone as formatDate, so a full timestamp or Date value no
// longer slips through and renders as "Invalid Date". Returns '' when the value
// can't be parsed, letting the caller fall back to a visit-number label.
export function formatShortDate(value) {
  if (!value) return '';
  const dateOnly = calendarDateFromDateOnlyValue(value);
  const date = dateOnly || new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    timeZone: SERVICE_REPORT_TIME_ZONE,
    month: 'short',
    day: 'numeric',
  });
}

// Timeline rows want a compact date ("Jul 10, 2026") — same robust
// date-only parse + report time zone as formatDate, different verbosity.
export function formatTimelineDate(value) {
  if (!value) return '';
  const dateOnly = calendarDateFromDateOnlyValue(value);
  const date = dateOnly || new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('en-US', {
    timeZone: SERVICE_REPORT_TIME_ZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function pressureDisplayNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.max(n, PRESSURE_INDEX_DISPLAY_FLOOR) * 10) / 10;
}

export function formatPressureIndex(value) {
  const n = pressureDisplayNumber(value);
  return n == null ? '—' : n.toFixed(1);
}

// Awaited variant for CTAs whose UI must only confirm on a RECORDED request
// (codex #3367 r3: a swallowed network error must not render "Request
// received"). Staff QA views post nothing and report success so the flow is
// previewable without polluting analytics.
export async function submitReportEvent(token, eventName, metadata = {}) {
  if (!token || !eventName) return { ok: false, status: 0, body: null };
  if (staffViewTokens.has(token)) return { ok: true, status: 200, body: null };
  try {
    const response = await fetch(`${API_BASE}/reports/${token}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventName, channel: 'public_report', metadata }),
    });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

export function trackReportEvent(token, eventName, metadata = {}) {
  if (!token || !eventName) return;
  if (staffViewTokens.has(token)) return;
  const key = `${token}:${eventName}:${JSON.stringify(metadata)}`;
  if (sentReportEvents.has(key)) return;
  sentReportEvents.add(key);
  fetch(`${API_BASE}/reports/${token}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventName, channel: 'public_report', metadata }),
    keepalive: true,
  }).catch(() => {});
}

export function uniqueStrings(values = []) {
  const seen = new Set();
  return values.map((value) => String(value || '').trim()).filter((value) => {
    if (!value) return false;
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function formatEnumLabel(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const special = {
    ghost_ant: 'ghost ants',
    american_roach: 'American roaches',
    german_roach: 'german roaches',
    fire_ant: 'fire ants',
    spider: 'spiders',
    perimeter_spray: 'Perimeter spray',
    bait_placement: 'Bait placement',
    spot_treatment: 'Spot treatment',
    pin_stream: 'Pin stream',
    broadcast_spray: 'Broadcast spray',
    granular_broadcast: 'Granular broadcast',
    fog_ulv: 'ULV fog',
    st_augustine: 'St. Augustine',
    in_ground: 'In-ground',
    front_yard: 'Front yard',
    back_yard: 'Back yard',
    side_yard: 'Side yard',
    close_up: 'Close-up',
    trouble_spot: 'Trouble spot',
    trouble: 'Trouble spot',
  };
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (special[key]) return special[key];
  return key.split('_').filter(Boolean).map((word, index) => (
    index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word
  )).join(' ');
}

export function applicationZoneIds(app = {}) {
  const ids = Array.isArray(app.zone_ids)
    ? app.zone_ids
    : (Array.isArray(app.zoneIds) ? app.zoneIds : []);
  return ids.map((id) => String(id)).filter(Boolean);
}

export function applicationProductName(app = {}) {
  return app.product?.name || app.productName || 'Product application';
}

// THE document button — theme-doc's docButton() is the canonical spec.
export function actionButtonStyle(kind = 'plain') {
  return docButton(kind === 'primary' ? 'primary' : 'chip');
}

function reserviceCardJoin(items) {
  const list = (Array.isArray(items) ? items : []).filter((item) => typeof item === 'string' && item);
  if (list.length <= 1) return list[0] || '';
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

const reserviceCardCapitalize = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : '');

export function reserviceCardView(card) {
  if (!card || typeof card !== 'object') return null;
  const told = card.youToldUs && typeof card.youToldUs === 'object' ? card.youToldUs : null;
  const did = card.whatWeDid && typeof card.whatWeDid === 'object' ? card.whatWeDid : null;
  const toldPests = Array.isArray(told?.pests) ? told.pests.filter(Boolean) : [];
  const toldLine = told && told.text
    ? `${told.lead ? `${told.lead} ` : ''}${told.quoted ? `\u201C${told.text}\u201D` : told.text}`
    : '';
  const rows = did ? [
    Array.isArray(did.pests) && did.pests.length ? ['Treated for', reserviceCardCapitalize(reserviceCardJoin(did.pests))] : null,
    did.where ? ['Where', reserviceCardCapitalize(did.where)] : null,
    did.found?.label ? ['Activity seen', did.found.label] : null,
  ].filter(Boolean) : [];
  return {
    toldLine,
    toldQuoted: Boolean(told?.quoted),
    toldPests,
    showTold: Boolean(told && (toldLine || toldPests.length)),
    rows,
    safetyLine: did?.safetyLine || '',
    showDid: Boolean(did && (rows.length || did.safetyLine)),
    topic: typeof card.stillSeeing === 'string' ? card.stillSeeing.trim() : '',
  };
}

const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

export function reserviceAsksView(report) {
  if (!report || typeof report !== 'object' || Number(report.version) !== 1) return null;
  const told = (Array.isArray(report.told) ? report.told : [])
    .map((row) => ({ label: textOf(row?.label), words: textOf(row?.words), quoted: row?.quoted === true }))
    .filter((row) => row.label);
  const did = (Array.isArray(report.did) ? report.did : [])
    .map((row) => ({ chip: textOf(row?.chip), subject: textOf(row?.subject), line: textOf(row?.line) }))
    .filter((row) => row.chip && row.line);
  const products = (Array.isArray(report.products) ? report.products : [])
    .map((row) => ({ name: textOf(row?.name), where: textOf(row?.where), how: textOf(row?.how) }))
    .filter((row) => row.name);
  if (!told.length) return null;
  return {
    title: textOf(report.title) || 'Your re-service',
    summary: textOf(report.summary),
    told,
    did,
    products,
    expectation: textOf(report.expectation),
    topic: textOf(report.stillSeeing),
  };
}

export function lawnScoreLabel(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) return 'Tracking';
  if (value >= 85) return 'Strong';
  if (value >= 70) return 'Healthy';
  if (value >= 55) return 'Watch';
  return 'Needs attention';
}

export function lawnMetricRows(assessment = {}) {
  const scores = assessment.scores || {};
  return [
    ['Density / Coverage', scores.turfDensity],
    ['Weed control', scores.weedSuppression],
    ['Color / Nutrients', scores.colorHealth],
    ['Stress / Damage', scores.stressDamage],
  ];
}

export function formatIrrigationInches(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${String(Number(n.toFixed(2))).replace(/\.00$/, '')}" / week`;
}

export function formatWaterInches(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  return `${String(Number(n.toFixed(2))).replace(/\.00$/, '')}"`;
}

export function lawnWaterLine(water = {}) {
  const dailyTotal = formatWaterInches(water.effectiveInchesToday);
  const dailyIrrigation = formatWaterInches(water.irrigationInchesPerDay);
  const dailyRain = formatWaterInches(water.rainfallInchesToday);
  const weeklyTotal = formatWaterInches(water.effectiveInches7d);
  const weeklyRain = formatWaterInches(water.rainfallInches7d);
  const target = formatWaterInches(water.targetInchesPerWeek);

  if (weeklyTotal && weeklyRain) {
    return `Estimated weekly water: ${weeklyTotal} including ${weeklyRain} recorded rainfall. Target is about ${target || '1"'} per week before site adjustments.`;
  }
  if (dailyTotal && dailyIrrigation && dailyRain) {
    return `Estimated water today: ${dailyTotal} from about ${dailyIrrigation} scheduled irrigation plus ${dailyRain} recorded rainfall. Target is about ${target || '1"'} per week before site adjustments.`;
  }
  if (dailyRain) {
    return `Rainfall accounted for today: ${dailyRain} recorded near the property. Target is about ${target || '1"'} per week before site adjustments.`;
  }
  if (dailyIrrigation) {
    return `Estimated irrigation: ${dailyIrrigation} per day from the weekly setting. Rainfall was not recorded for this visit.`;
  }
  return '';
}

export function lawnAssessmentBody(assessment = {}) {
  const snapshotSummary = String(assessment.snapshot?.summary || '').trim();
  if (snapshotSummary) return snapshotSummary;
  const snapshotFinding = (assessment.snapshot?.findings || [])
    .map((finding) => String(finding.customerCopy || '').trim())
    .find(Boolean);
  if (snapshotFinding) return snapshotFinding;
  const observations = String(assessment.observations || assessment.scores?.observations || '').trim();
  if (observations) return observations;
  const profile = assessment.turfProfile;
  const rawGrass = String(profile?.grassType || '').toLowerCase().trim();
  if (rawGrass && rawGrass !== 'unknown' && rawGrass !== 'mixed') {
    return `Assessment captured for ${formatEnumLabel(profile.grassType).toLowerCase()} turf. Scores reflect visible turf density, weed control, color, fungus signal, and thatch conditions.`;
  }
  return 'Assessment scores reflect visible turf density, weed control, color health, fungus control, and thatch conditions documented during this lawn visit.';
}

// Alt text for a lawn photo in the strip. GATE_LAWN_PHOTO_LABEL_PICK: a technician-chosen customer label
// (labelPicked, present only while the gate is live) names the photo; otherwise the legacy type wording, as before.
export function lawnPhotoAlt(photo) {
  if (photo?.labelPicked) return `Lawn ${String(photo.labelPicked).toLowerCase()}`;
  return photo?.type ? `Lawn ${formatEnumLabel(photo.type).toLowerCase()}` : 'Lawn assessment photo';
}

export function recommendedFinding(findings = []) {
  const ranked = [...findings].sort((a, b) => {
    const rank = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };
    return (rank[String(b.severity || '').toLowerCase()] || 0) - (rank[String(a.severity || '').toLowerCase()] || 0);
  });
  return ranked.find((finding) => String(finding.recommendation || '').trim()) || null;
}
