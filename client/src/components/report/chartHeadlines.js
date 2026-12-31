// The words over each customer report chart: the point first, from the chart's own numbers (customer-doc-style-guide.md,
// "Charts"). Every sentence is fixed and states only what the chart shows. null means there is no point to make, and the
// chart keeps its name.
const inches = (n) => `${Number(Math.abs(n).toFixed(2))}"`;
const score = (n) => Number(n.toFixed(1));

// 0.25" either way is on target, the same as the server's water status (lawn-water-area.js).
export function waterGapHeadline(gap) {
  if (gap < -0.25) return `Water was ${inches(gap)} below the weekly target`;
  if (gap > 0.25) return `Water was ${inches(gap)} above the weekly target`;
  return 'Water was on the weekly target';
}

const WATER_STATUS = {
  low: 'Water was below the weekly target',
  balanced: 'Water was on the weekly target',
  high: 'Water was above the weekly target',
};
// With no watering schedule on file the total is only rain, so nothing is claimed.
export const waterWeekHeadline = (water) => (water.scheduleOnFile === false ? null : WATER_STATUS[water.status] || null);

export function mowingTrendHeadline(height, band) {
  if (!band) return `Your grass was last measured at ${inches(height)}`;
  const [lo, hi] = band.map(Number);
  if (height < lo) return `Your grass was ${inches(lo - height)} shorter than ideal`;
  if (height > hi) return `Your grass was ${inches(height - hi)} taller than ideal`;
  return 'Your grass was at an ideal height';
}

const MOWING_STATUS = { too_short: 'Your grass is a bit short', too_tall: 'Your grass is a bit tall', ideal: 'Your grass is at an ideal height' };
export const mowingHeadline = (status) => MOWING_STATUS[status] || null;

export function rainHeadline(amounts) {
  const wet = amounts.filter((amount) => Number(amount.toFixed(2)) > 0).length;
  if (wet === 0) return `No rain in the last ${amounts.length} days`;
  if (wet === amounts.length) return `Rain fell on all of the last ${wet} days`;
  return `Rain fell on ${wet} of the last ${amounts.length} days`;
}

// "Down from" belongs to the server's progress note on the same card, so it is not used here.
export function scoreHistoryHeadline(first, last) {
  const [from, to] = [score(first), score(last)];
  if (from === to) return `The score is ${to}, the same as where it started`;
  return `The score ${to < from ? 'fell' : 'rose'} from ${from} to ${to}`;
}
