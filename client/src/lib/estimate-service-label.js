// The service words the estimate's title line prints, and the two reads of the
// /data pricing they share with the page.
export function pricingServices(pricing = {}) {
  if (Array.isArray(pricing?.services) && pricing.services.length > 0) return pricing.services;
  const frequencies = Array.isArray(pricing?.frequencies) ? pricing.frequencies : [];
  if (!frequencies.length) return [];
  return [{
    key: 'pest_control',
    label: 'Pest Control',
    isRecurring: true,
    isPest: true,
    defaultFrequencyKey: frequencies[0]?.key || null,
    frequencies,
    setupFee: pricing?.setupFee || null,
    oneTimeContribution: null,
    intelligence: { metrics: [], chips: [] },
    quoteRequired: pricing?.quoteRequired === true,
    copy: null,
  }];
}

export function isNonBillableBreakdownRow(item = {}) {
  const raw = [item.service, item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  if (/(inspection|field review|office review)/.test(raw)) return true;
  if (raw.includes('waveguard setup')) return true;
  const amount = Number(item.amount ?? item.price ?? item.total);
  return Number.isFinite(amount) && amount <= 0;
}

function serviceLabelForKey(key) {
  switch (key) {
    case 'tree_shrub': return 'Tree & Shrub';
    case 'lawn_care': return 'Lawn Care';
    case 'mosquito': return 'Mosquito Control';
    case 'mosquito_misting': return 'Mosquito Misting Service Plan';
    case 'termite_bait': return 'Termite Bait';
    case 'palm_injection': return 'Palm Injection';
    case 'rodent_bait': return 'Rodent Bait Stations';
    case 'pest_control': return 'Pest Control';
    default: return 'Service';
  }
}

// Customer-facing service label — normalizes the server's short section
// labels (owner directive: "Mosquito" always reads "Mosquito Control").
function displayServiceLabel(label) {
  const clean = String(label || '').trim();
  return /^mosquito$/i.test(clean) ? 'Mosquito Control' : clean;
}

// Every billable one-time line, not only the first. Fee and review rows are not quoted
// services, but they beat "One-time service" when nothing billable remains.
function oneTimeOnlyLabel(pricing) {
  const rows = (pricing?.oneTimeBreakdown?.items || []).filter((item) => item && item.kind !== 'discount');
  const billable = rows.filter((item) => !isNonBillableBreakdownRow(item));
  const names = (billable.length ? billable : rows).map((item) => String(item.label || '').trim()).filter(Boolean);
  return [...new Set(names)].join(' + ') || 'One-time service';
}

function leadService(frequency, pricing) {
  const services = Array.isArray(pricing?.services) ? pricing.services : [];
  const service = services.find((row) => row?.isRecurring) || services[0];
  return displayServiceLabel(service?.label)
    || serviceLabelForKey(frequency?.serviceCategory || service?.key || pricing?.serviceCategory || 'pest_control');
}

// "Quarterly Pest Control", or the cadence alone when it already names the service.
function cadenceLabel(cadence, service) {
  if (!cadence) return '';
  const [left, right] = [cadence.toLowerCase(), service.toLowerCase()];
  return left.includes(right) || right.includes(left) ? cadence : `${cadence} ${service}`;
}

// `acceptedMode` pins the label to what the customer accepted ('one_time' | 'recurring'):
// a booked estimate must not offer the "X or One-Time X" choice again.
export function getServiceLabel(frequency, estimate, pricing, acceptedMode = null) {
  if (estimate?.isOneTimeOnly) return oneTimeOnlyLabel(pricing);
  const recurring = pricingServices(pricing).filter((section) => section?.isRecurring);
  if (recurring.length > 1) {
    return recurring.map((section) => displayServiceLabel(section.label) || serviceLabelForKey(section.key)).join(' + ');
  }
  const service = leadService(frequency, pricing);
  if (acceptedMode === 'one_time') return `One-Time ${service}`;
  const withCadence = cadenceLabel(frequency?.label, service);
  if (!acceptedMode && estimate?.showOneTimeOption && pricing?.anchorOneTimePrice > 0) {
    return `${withCadence || service} or One-Time ${service}`;
  }
  return withCadence || 'Custom quote';
}
