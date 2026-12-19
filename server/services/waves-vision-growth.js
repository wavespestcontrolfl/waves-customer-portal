/**
 * Waves Vision Phase 2-3 Growth & Commercial Field Engines ($0/mo, deterministic).
 */
const DEFAULT_CONTRIBUTION_BY_SERVICE = Object.freeze({
  pest: 79.36, pest_control: 79.36, rodent: 120.0, termite: 150.0,
  tree_shrub: 45.0, mosquito: 55.0, lawn: 26.0, lawn_care: 26.0,
});

function haversineMiles(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const toRad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estimateAddedDriveMinutes(opp, slot) {
  const miles = haversineMiles(opp.lat, opp.lng, slot.anchorLat, slot.anchorLng);
  return miles === null ? 15 : Math.max(2, Math.round(miles * 2.8));
}

function pickNearestSlot(opp, openSlots) {
  let bestSlot = null;
  let bestDriveMin = 15;
  for (const slot of openSlots.filter(Boolean)) {
    const driveMin = estimateAddedDriveMinutes(opp, slot);
    if (!bestSlot || driveMin < bestDriveMin) { bestSlot = slot; bestDriveMin = driveMin; }
  }
  return { bestSlot, bestDriveMin };
}

function scoreOpportunity(opp, openSlots) {
  const svcKey = String(opp.serviceKey || 'pest').toLowerCase().trim();
  const parsedProfit = Number(opp.estimatedProfit);
  const contribution = Number.isFinite(parsedProfit) ? parsedProfit : (DEFAULT_CONTRIBUTION_BY_SERVICE[svcKey] ?? 50);
  const { bestSlot, bestDriveMin } = pickNearestSlot(opp, openSlots);
  return {
    id: opp.id,
    serviceKey: svcKey,
    source: opp.source || 'field_capture',
    estimatedProfit: Number(contribution.toFixed(2)),
    addedDriveMinutes: bestDriveMin,
    profitPerDriveMinute: Number((contribution / Math.max(5, bestDriveMin)).toFixed(2)),
    recommendedSlot: bestSlot ? {
      date: bestSlot.date,
      technicianId: bestSlot.technicianId || null,
      technicianName: bestSlot.technicianName || null,
      windowStart: bestSlot.windowStart || null,
    } : null,
    note: String(opp.note || '').trim().slice(0, 180),
    manualOutreachRequired: true,
  };
}

function rankRouteGapOpportunities({ opportunities = [], openSlots = [] } = {}) {
  return opportunities
    .filter((opp) => Boolean(opp?.id))
    .map((opp) => scoreOpportunity(opp, openSlots))
    .sort((a, b) => (b.profitPerDriveMinute - a.profitPerDriveMinute) || (b.estimatedProfit - a.estimatedProfit));
}

const ZONE_RULES = [
  [/\b(front|curb|street|driveway)\b/, 'front'],
  [/\b(close[\s-]?up|blade|macro|detail)\b/, 'closeup'],
  [/\b(problem|damage|brown|patch|chinch|weed|fungus)\b/, 'problem_spot'],
  [/\b(back|rear|lanai|pool|patio)\b/, 'back'],
  [/\b(side|east|west|north|south)\b/, 'side'],
];

function matchZoneText(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return null;
  return ZONE_RULES.find(([re]) => re.test(lower))?.[1] || null;
}

function normalizeZoneAngle(photo) {
  return matchZoneText(photo?.zone) || matchZoneText(photo?.slot) || matchZoneText(photo?.caption) || 'general';
}

function toManifestFrame(photo, cutoffMs) {
  if (!photo) return null;
  const ts = photo.capturedAt ? new Date(photo.capturedAt).getTime() : NaN;
  if (Number.isFinite(ts) && ts < cutoffMs) return null;
  return {
    id: photo.id || null,
    s3Key: photo.s3Key || photo.s3_key || null,
    capturedAt: photo.capturedAt || null,
    caption: String(photo.caption || '').trim().slice(0, 140),
    zone: normalizeZoneAngle(photo),
  };
}

function buildMatchedLawnProgressManifest({ customerId = null, photos = [], months = 6, now = new Date() } = {}) {
  const cutoffMs = now.getTime() - (Math.max(1, Number(months) || 6) * 31 * 86400000);
  const byZone = new Map();
  for (const frame of photos.map((p) => toManifestFrame(p, cutoffMs)).filter(Boolean)) {
    const bucket = byZone.get(frame.zone) || [];
    bucket.push(frame);
    byZone.set(frame.zone, bucket);
  }
  const sequences = [...byZone.entries()]
    .filter(([, list]) => list.length >= 2)
    .map(([zone, list]) => {
      list.sort((a, b) => String(a.capturedAt || '').localeCompare(String(b.capturedAt || '')));
      return {
        zone,
        frameCount: list.length,
        firstCapturedAt: list[0].capturedAt,
        lastCapturedAt: list[list.length - 1].capturedAt,
        frames: list,
      };
    })
    .sort((a, b) => b.frameCount - a.frameCount);

  return { customerId, months, readyForReel: sequences.length > 0, customerSendRequiresApproval: true, sequences };
}

const STATION_SPLIT_RE = /(?=\b(?:station|box|trap)\s*#?\s*\d+\b)/i;
const STATION_HEAD_RE = /^\s*(?:station|box|trap)\s*#?\s*(\d+)\b[:,-]?\s*(.*)$/i;
const BLOCKS_RE = /\b(?:replaced|added|put|refilled)\s+(\d+)\s*(?:blocks?|baits?|soft\s*baits?|packs?)?\b/i;

const NEGATED_ACTIVITY_RE = /\b(?:no\s+(?:activity|feeding|droppings|signs|hits?|evidence)|zero\s+(?:activity|feeding|droppings))\b/;
const REPLACED_RE = /\b(?:replaced|refilled|added)\b/;
const STATION_STATUS_RULES = [
  [/\b(missing|gone|lost|removed)\b/, 'missing'],
  [/\b(damaged|broken|crushed|unlocked|wet|moldy)\b/, 'damaged'],
  [/\b(hit|eaten|activity|droppings|chewed|fed|feeding|partial|half|empty|consumed|replaced)\b/, 'activity'],
  [/\b(clean|clear|untouched|good|ok|no\s+activity|intact|zero)\b/, 'clean'],
];

function classifyStationStatus(body) {
  const lower = body.toLowerCase();
  if (NEGATED_ACTIVITY_RE.test(lower) && !REPLACED_RE.test(lower)) return 'clean';
  return STATION_STATUS_RULES.find(([re]) => re.test(lower))?.[1] || 'checked';
}

function parseBaitStationVoiceLog(transcript, { now = new Date() } = {}) {
  const raw = String(transcript || '').trim();
  if (!raw) {
    return { stations: [], summary: { totalLogged: 0, activityCount: 0, missingCount: 0, damagedCount: 0, totalBlocksReplaced: 0 }, needsTechConfirm: true };
  }
  const byNumber = new Map();
  const recordedAt = now.toISOString();
  for (const chunk of raw.split(STATION_SPLIT_RE).map((s) => s.trim()).filter(Boolean)) {
    const m = STATION_HEAD_RE.exec(chunk);
    const stationNumber = m ? Number(m[1]) : 0;
    if (!Number.isInteger(stationNumber) || stationNumber <= 0 || stationNumber > 999) continue;
    const body = m[2].replace(/[.,;\s]+$/, '').trim();
    const bm = BLOCKS_RE.exec(body);
    byNumber.set(stationNumber, {
      stationNumber,
      status: classifyStationStatus(body),
      blocksReplaced: bm ? Math.min(20, Number(bm[1])) : 0,
      note: body.slice(0, 160),
      recordedAt,
    });
  }
  const stations = [...byNumber.values()].sort((a, b) => a.stationNumber - b.stationNumber);
  const summary = {
    totalLogged: stations.length,
    activityCount: stations.filter((s) => s.status === 'activity').length,
    missingCount: stations.filter((s) => s.status === 'missing').length,
    damagedCount: stations.filter((s) => s.status === 'damaged').length,
    totalBlocksReplaced: stations.reduce((sum, s) => sum + s.blocksReplaced, 0),
  };
  return { stations, summary, needsTechConfirm: true };
}

module.exports = {
  DEFAULT_CONTRIBUTION_BY_SERVICE,
  rankRouteGapOpportunities,
  buildMatchedLawnProgressManifest,
  parseBaitStationVoiceLog,
};
