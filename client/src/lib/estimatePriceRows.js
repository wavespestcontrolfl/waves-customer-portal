// What the priced estimate says, one row per service the person picked. Every figure is the server's
// own number, only regrouped: a plan shows its price per application after the WaveGuard discount, a
// one-time job its price, and any line that belongs to no picked service (a setup fee, an add-on) gets its own row.

const cents = (value) => Math.round(Number(value) * 100) / 100;

function plans(estimate) {
  const recurring = estimate.recurring || {};
  const lines = (recurring.services || []).map((row) => ({
    service: row.service, name: row.name, year: Number(row.annualAfterDiscount ?? row.mo * 12), count: Number(row.visitsPerYear) || 0, quote: row.quoteRequired === true,
  }));
  const palm = estimate.results?.injection;
  if (recurring.palmInjectionAnn > 0) lines.push({ service: 'palm_injection', name: 'Palm injection', year: Number(recurring.palmInjectionAnn), count: Number(palm?.appsPerYear) || 0 });
  return lines;
}

// Why plugging has no price: the server sells it up to this many sq ft (its own numbers, sent with the line).
function overLimit({ service, quoteRequired, pricingKnobs }) {
  if (service !== 'plugging' || !quoteRequired || !pricingKnobs) return '';
  return `Over ${(pricingKnobs.maxAutoQuoteTrays * pricingKnobs.plugsPerTray).toLocaleString('en-US')} sq ft`;
}

function oneTimers(estimate) {
  const oneTime = estimate.oneTime || {};
  const lines = [...(oneTime.items || []), ...(oneTime.specItems || [])].map((row) => ({
    service: row.service, name: row.name, price: Number(row.priceAfterDiscount ?? row.price ?? 0), quote: row.quoteRequired === true, limit: overLimit(row),
  }));
  if (oneTime.membershipFee > 0) lines.push({ service: 'setup_fee', name: 'Setup fee', price: Number(oneTime.membershipFee) });
  return lines;
}

const LINE_NAMES = { rodent_bait_setup: 'Rodent bait station setup' };
const extraRow = (line) => ({
  key: `${line.service}:${line.name}`, name: LINE_NAMES[line.service] || line.name || 'Other',
  price: line.year === undefined ? cents(line.price) : cents(line.count ? line.year / line.count : line.year),
  count: line.count || null, yearly: line.year !== undefined && !line.count, quote: line.quote,
});

export function priceRows(estimate, services) {
  if (!estimate) return { rows: services.map((service) => ({ service, price: null })), extras: [] };
  const recurring = plans(estimate);
  const once = oneTimers(estimate);
  const used = new Set();
  const rows = services.map((service) => {
    const mine = (lines) => lines.filter((line) => service.lines.includes(line.service) && !used.has(line));
    const plan = mine(recurring);
    const jobs = mine(once);
    [...plan, ...jobs].forEach((line) => used.add(line));
    if (!plan.length && !jobs.length) return { service, price: null, missing: true };
    if ([...plan, ...jobs].some((line) => line.quote)) return { service, price: null, quote: true, limit: [...plan, ...jobs].find((line) => line.limit)?.limit };
    const [first] = plan;
    if (!first) return { service, price: cents(jobs.reduce((sum, line) => sum + line.price, 0)) };
    // A plan and a one-time line are different kinds of money: the plan stays on the row, the rest shows below.
    [...plan.slice(1), ...jobs].forEach((line) => used.delete(line));
    return { service, price: cents(first.count ? first.year / first.count : first.year), count: first.count || null, yearly: !first.count };
  });
  const extras = [...recurring, ...once].filter((line) => !used.has(line)).filter((line) => line.quote || line.price !== 0).map(extraRow);
  return { rows, extras };
}

// The WaveGuard level always shows and nobody edits it (owner 2026-12-24). The server sets it from the number of plans,
// the ones the customer already has included. `serviceCount` is 0 for one-time jobs and commercial plans, which have none.
function waveGuardLine({ waveGuardTier, tier, discount, savings }) {
  const applied = savings > 0 ? `${Math.round(discount * 100)}% off for the year` : 'Does not apply to these services';
  return { key: 'waveguard', name: `WaveGuard ${waveGuardTier || tier}`, facts: discount > 0 ? applied : 'No discount', amount: cents(savings || 0) };
}

// The discounts, shaped like the service rows. A discount that takes nothing off still shows, so it can be removed.
export function discountLines(estimate) {
  const lines = [];
  const recurring = estimate?.recurring || {};
  if (recurring.serviceCount > 0) lines.push(waveGuardLine(recurring));
  const given = estimate?.manualDiscount;
  if (given) {
    const size = given.type === 'PERCENT' ? `${given.value}% off` : '';
    const when = given.oneTimeAmount > 0 ? (given.recurringAmount > 0 ? 'for the first year' : '') : 'for the year';
    const amount = cents(given.amount || 0);
    lines.push({ key: 'given', name: given.label || 'Discount', facts: amount > 0 ? [size, when].filter(Boolean).join(' ') : 'Does not apply to these services', amount });
  }
  return lines;
}
