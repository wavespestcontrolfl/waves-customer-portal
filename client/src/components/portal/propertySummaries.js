// What each closed group on My Property says: the customer's saved answers, or
// "Not added". Gate, garage and lockbox codes are never spelled out here.
const NONE = 'Not added';
const text = (value) => String(value ?? '').trim();
const cap = (value) => value.charAt(0).toUpperCase() + value.slice(1);
const list = (value) => (Array.isArray(value) ? value : []);
const joinWords = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
const sentence = (parts) => { const kept = parts.map(text).filter(Boolean); return kept.length ? cap(kept.join(', ')) : NONE; };
const plural = (count, noun) => `${count} ${noun}${Number(count) === 1 ? '' : 's'}`;

const CODE_FIELDS = ['neighborhoodGateCode', 'propertyGateCode', 'garageCode', 'lockboxCode'];
export function accessSummary(prefs) {
  const codes = CODE_FIELDS.filter((field) => text(prefs[field])).length;
  const parts = [
    codes ? `${plural(codes, 'code')} saved` : '',
    text(prefs.sideGateAccess) ? `Side gate: ${text(prefs.sideGateAccess)}` : '',
    text(prefs.parkingNotes),
  ].filter(Boolean).map((part) => part.replace(/\.$/, ''));
  return parts.length ? parts.join('. ') : NONE;
}

export function petsSummary(petCount, plan) {
  if (!(petCount > 0)) return 'No pets listed';
  return [plural(petCount, 'pet'), cap(text(plan))].filter(Boolean).join('. ');
}

const TIME_LABELS = { early_morning: 'mornings', morning: 'mornings', midday: 'afternoons', afternoon: 'afternoons' };
export function scheduleSummary({ preferredDay, preferredTime }) {
  const day = text(preferredDay) && preferredDay !== 'no_preference' ? cap(text(preferredDay)) : 'Any day';
  return `${day}, ${TIME_LABELS[preferredTime] || 'any time'}`;
}

export function pestVisitSummary(prefs) {
  const state = (key) => (prefs[key] !== false ? 'on' : 'off');
  return `Inside spraying ${state('interior_spray')}, eave sweep ${state('exterior_sweep')}`;
}

const WATER_LABELS = { county: 'county water', reclaimed: 'reclaimed water', well: 'well water' };
function wateringAmount({ irrigationInchesPerWeek, irrigationRunMinutes }) {
  if (Number(irrigationInchesPerWeek) > 0) return `${Number(Number(irrigationInchesPerWeek).toFixed(2))} inches a week`;
  return Number(irrigationRunMinutes) > 0 ? `${Number(irrigationRunMinutes)} minutes a zone` : '';
}
export function sprinklerSummary(prefs) {
  const parts = [
    prefs.irrigationZones ? plural(prefs.irrigationZones, 'zone') : '',
    joinWords(list(prefs.wateringDays).map((day) => cap(text(day)))),
    wateringAmount(prefs),
    prefs.rainSensor ? 'rain sensor' : '',
    WATER_LABELS[prefs.irrigationWaterSource] || '',
  ];
  const other = list(prefs.irrigationSystemType).length || [prefs.irrigationControllerLocation, prefs.irrigationScheduleNotes, prefs.irrigationIssues].some(text);
  const summary = sentence(parts);
  // Any saved answer counts: notes alone must not read as empty.
  return summary === NONE && other ? 'Details saved' : summary;
}

const MOWING_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MOWING_TIMES = { morning: 'mornings', midday: 'midday', afternoon: 'afternoons', varies: 'time varies' };
export function mowingSummary(prefs) {
  const days = joinWords(MOWING_DAYS.filter((day) => list(prefs.mowingDays).includes(day)));
  const time = MOWING_TIMES[prefs.mowingTimeOfDay] || '';
  return sentence([time === 'time varies' && days ? `${days}, ${time}` : `${days} ${time}`, prefs.mowingNotes]);
}

const HOA_RULE_FIELDS = ['hoaPhone', 'hoaEmail', 'hoaLawnHeight', 'hoaInspectionPeriod', 'hoaRestrictions', 'hoaSignageRules', 'hoaTimingRestrictions'];
export function hoaSummary(prefs) {
  const name = text(prefs.hoaName) || text(prefs.hoaCompany);
  return name || (HOA_RULE_FIELDS.some((field) => text(prefs[field])) ? 'Rules saved' : NONE);
}

export function notesSummary(prefs) {
  return [prefs.accessNotes, prefs.specialInstructions].map(text).filter(Boolean).join(' ') || NONE;
}

// "St. Augustine lawn, 4,800 sq ft. Beds 650 sq ft. Lot 9,800 sq ft."
export function propertyFacts({ turf, lawnSqFt, bedSqFt, lotSqFt }) {
  const area = (value) => (Number(value) > 0 ? `${Number(value).toLocaleString('en-US')} sq ft` : '');
  const lawn = [text(turf) ? `${text(turf)} lawn` : '', area(lawnSqFt)].filter(Boolean).join(', ');
  const parts = [
    lawn && !text(turf) ? `Lawn ${lawn}` : lawn,
    area(bedSqFt) && `Beds ${area(bedSqFt)}`,
    area(lotSqFt) && `Lot ${area(lotSqFt)}`,
  ].filter(Boolean);
  return parts.length ? `${parts.join('. ')}.` : '';
}
