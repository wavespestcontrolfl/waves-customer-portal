// Pure 1-tap dosage helpers for Fast Complete sheets. Every helper returns a
// suggestion object ({ amount, unit, label }) for the tech to accept with one
// tap; unconfirmed calculated chemical amounts are never forced into an input
// automatically (owner ruling 2026-10-01 & 2026-12-03).

import { TSP_PER_FL_OZ, submittedAmount } from './measure-units';

const round1 = (value) => Math.round(value * 10) / 10;
const roundQuarter = (value) => Math.max(0.5, Math.round(value * 4) / 4);
const fmtNum = (value) => String(round1(value));
const fmtSqft = (sqft) => `${Math.round(sqft).toLocaleString('en-US')} sq ft`;

const HOUSE_FOUR_GAL = [
  { match: /^taurus\s*sc\b/i, four: 1.6, six: 2.4, isTaurus: true },
  { match: /^lesco\s*cross-?check\s*plus\b/i, four: 2.5, six: 3.75 },
  { match: /^lesco\s*90\s*\/?\s*10\b/i, four: 0.25, six: 0.375 },
];

function mosquitoSuggestedDose(name, dosageHints) {
  const sqft = Number(dosageHints?.mosquitoAreaSqft);
  if (!(sqft > 0)) return null;
  const gal = roundQuarter(sqft / 1500);
  const est = dosageHints?.mosquitoAreaEstimated ? ' (Estimated)' : '';
  const suffix = `~${gal} gal · ${fmtSqft(sqft)}${est}`;
  if (/suspend\s*polyzone/i.test(name)) {
    return { amount: fmtNum(gal * 1.1), unit: 'fl_oz', label: suffix };
  }
  if (/tekko\s*pro/i.test(name)) {
    return { amount: fmtNum(gal * 1.0), unit: 'fl_oz', label: suffix };
  }
  return null;
}

function fireAntSuggestedDose(name, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0) || !/topchoice/i.test(name)) return null;
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  const amount = Math.max(0.5, round1((sqft / 1000) * 2));
  return { amount: fmtNum(amount), unit: 'lb', label: `2 lb/1k · ${fmtSqft(sqft)}${est}` };
}

function tickSuggestedDose(name, dosageHints) {
  const sqft = Number(dosageHints?.lawnSqft);
  if (!(sqft > 0)) return null;
  const gal = roundQuarter(sqft / 1000);
  const est = dosageHints?.lawnSqftEstimated ? ' (Estimated)' : '';
  const suffix = `~${gal} gal · ${fmtSqft(sqft)}${est}`;
  if (/cross-?check\s*plus|tekko\s*pro/i.test(name)) {
    return { amount: fmtNum(gal * 1.0), unit: 'fl_oz', label: suffix };
  }
  return null;
}

export function suggestedSpecialtyDose(row, { programKey, visitReason, dosageHints } = {}) {
  const name = String(row?.name || '').trim();
  if (!name || !dosageHints) return null;
  if (programKey === 'mosquito') return mosquitoSuggestedDose(name, dosageHints);
  if (programKey === 'pest' && visitReason === 'fire_ant_service') return fireAntSuggestedDose(name, dosageHints);
  if (programKey === 'pest' && visitReason === 'tick_service') return tickSuggestedDose(name, dosageHints);
  return null;
}

const rowFlOz = (row) => (
  row.amountUnit === 'tsp' ? submittedAmount(row.totalAmount, 'tsp').totalAmount : Number(row.totalAmount)
);

const taurusAtStandardRate = ({ spec, row }) => (
  !spec.isTaurus || row.rateInput == null || Math.abs(Number(row.rateInput) - 0.4) < 0.01
);

export function largeHomePestChip(rows, homeSqft) {
  const sqft = Number(homeSqft);
  if (!(sqft > 3500) || !Array.isArray(rows) || !rows.length) return null;
  const matched = HOUSE_FOUR_GAL.map((spec) => {
    const row = rows.find((candidate) => spec.match.test(String(candidate?.name || '').trim()));
    return row ? { spec, row } : null;
  });
  if (matched.some((item) => !item || !item.row.active || !taurusAtStandardRate(item))) return null;

  const isScaled = matched.every(({ spec, row }) => Math.abs(rowFlOz(row) - spec.six) < 0.01);
  const isBase = matched.every(({ spec, row }) => Math.abs(rowFlOz(row) - spec.four) < 0.01);
  if (!isScaled && !isBase) return null;

  const targetScaled = !isScaled;
  const patches = Object.fromEntries(
    matched.map(({ spec, row }) => {
      const targetOz = targetScaled ? spec.six : spec.four;
      const totalAmount = String(row.amountUnit === 'tsp' ? Math.round(targetOz * TSP_PER_FL_OZ * 100) / 100 : targetOz);
      const taurusPatch = spec.isTaurus ? { rateInput: targetScaled ? '0.4' : null, rateMethod: null } : {};
      return [row.productId, { totalAmount, ...taurusPatch }];
    }),
  );
  return {
    isScaled,
    label: isScaled
      ? `Using 6 gal (1.5x · ${fmtSqft(sqft)}) — tap for 4 gal`
      : `Scale to 6 gal mix (1.5x · ${fmtSqft(sqft)})`,
    patches,
  };
}

function palmTotals(palmCount, palmLarge, lastPalms) {
  const typedTotal = Number(palmCount);
  if (typedTotal > 0) {
    const large = Math.min(typedTotal, Math.max(0, Number(palmLarge) || 0));
    return { total: typedTotal, large };
  }
  const lastTotal = Number(lastPalms?.count);
  if (lastTotal > 0) {
    const large = Math.min(lastTotal, Math.max(0, Number(lastPalms?.large) || 0));
    return { total: lastTotal, large };
  }
  return null;
}

const PALM_GRANULAR_NAME_RE = /\b(?:8-0-12|8-2-12|palm\s*(?:special|fert(?:ilizer)?|&\s*tropical)|lesco.*palm)\b/i;
const PALM_NON_GRANULAR_NAME_RE = /\b(?:jet|inject|liquid|micro)\b/i;

export function isGranularPalmFertilizer(row) {
  const name = String(row?.name || '').trim();
  if (!PALM_GRANULAR_NAME_RE.test(name) || PALM_NON_GRANULAR_NAME_RE.test(name)) return false;
  if (row?.dimension && row.dimension !== 'weight') return false;
  if (row?.method === 'trunk_injection') return false;
  const meta = row?.product ?? row;
  const cat = String(meta?.category || '').toLowerCase();
  const form = String(meta?.formulation || '').toLowerCase();
  return (!cat || /fert/.test(cat)) && (!form || /gran/.test(form));
}

export function suggestedTreeShrubDose(row, { bedSqft, palmCount, palmLarge, lastPalms } = {}) {
  const name = String(row?.name || '').trim();
  if (!name) return null;
  if (/\bsnapshot\b/i.test(name) && Number(bedSqft) > 0) {
    const sqft = Number(bedSqft);
    const amount = Math.max(0.1, round1((sqft / 1000) * 3.45));
    return { amount: fmtNum(amount), unit: 'lb', label: `3.45 lb/1k · ${fmtSqft(sqft)} bed` };
  }
  if (/\b13-0-13\b/i.test(name)) {
    const sqft = Number(row?.areaValue) > 0 ? Number(row.areaValue) : Number(bedSqft);
    if (!(sqft > 0)) return null;
    // Floor to 2 decimals so suggested cap doses never exceed 0.75 lb/100 sq ft (7.5 lb/1k).
    const maxDose = Math.floor(((sqft / 100) * 0.75) * 100 + 1e-9) / 100;
    if (!(maxDose > 0)) return null;
    return { amount: String(maxDose), unit: 'lb', label: `0.75 lb/100 sq ft max · ${fmtSqft(sqft)}` };
  }
  if (isGranularPalmFertilizer(row)) {
    const counts = palmTotals(palmCount, palmLarge, lastPalms);
    if (!counts) return null;
    const std = Math.max(0, counts.total - counts.large);
    const amount = round1(std * 1.5 + counts.large * 3.0);
    return {
      amount: fmtNum(amount),
      unit: 'lb',
      label: `${counts.total} palm${counts.total === 1 ? '' : 's'} (1.5 lb std / 3 lb lg)`,
    };
  }
  return null;
}

export function servicedOrActiveStationCount(stationStatuses) {
  if (!Array.isArray(stationStatuses)) return 0;
  return stationStatuses.filter(([, status]) => status === 'serviced' || status === 'activity').length;
}

export function suggestedStationBaitDose(row, stationBait, servicedOrActiveCount) {
  if (!row || !stationBait || !(stationBait.perStation > 0) || !(servicedOrActiveCount > 0)) return null;
  if (String(row.productId) !== String(stationBait.productId)) return null;
  const total = Math.round(servicedOrActiveCount * stationBait.perStation);
  return {
    amount: String(total),
    unit: stationBait.unit || 'each',
    label: `${servicedOrActiveCount} serviced/active × ${stationBait.perStation}`,
  };
}
