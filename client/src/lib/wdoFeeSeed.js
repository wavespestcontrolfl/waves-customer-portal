// Pure fee-seed derivation for WDO reports opened from a scheduled visit.
// Shared by CreateProjectModal and DispatchPageV2 without pulling the modal
// chunk into the initial Schedule bundle.
const ADDON_SEED_PRICE_KEYS = ['estimatedPrice', 'estimated_price', 'basePrice', 'base_price', 'price'];

function addonSeedPrice(addon) {
  if (!addon) return 0;
  for (const key of ADDON_SEED_PRICE_KEYS) {
    const raw = addon[key];
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') continue;
    const val = Number(raw);
    if (Number.isFinite(val) && val >= 0) return val;
  }
  return 0;
}

function sumAddonSeedPrices(addons) {
  if (!Array.isArray(addons)) return 0;
  return addons.reduce((sum, addon) => sum + addonSeedPrice(addon), 0);
}

function unDiscountedPrimarySeed(service, primary) {
  const discounted = Number(service.discountAmount || service.discount_amount || 0) > 0
    || Number(service.primaryLineDiscount || service.primary_line_discount || 0) > 0;
  if (discounted) return '';
  return Number.isFinite(primary) && primary > 0 ? primary : '';
}

export function wdoFeeSeedFromVisit(service) {
  if (!service) return '';
  const addons = Array.isArray(service.serviceAddons) ? service.serviceAddons : [];
  if (addons.some((a) => a?.hasBillablePrice === true && addonSeedPrice(a) <= 0)) return '';
  const addonTotal = sumAddonSeedPrices(addons);
  const primary = Number(service.primaryLinePrice ?? service.primary_line_price);
  const rawEst = service.estimatedPrice ?? service.estimated_price;
  if (addonTotal <= 0) {
    if (rawEst != null && rawEst !== '') return rawEst;
    return unDiscountedPrimarySeed(service, primary);
  }
  const est = Number(rawEst);
  if (!unDiscountedPrimarySeed(service, primary) || rawEst == null || rawEst === '' || !Number.isFinite(est)) return '';
  return Math.round((primary + addonTotal) * 100) === Math.round(est * 100) ? primary : '';
}
