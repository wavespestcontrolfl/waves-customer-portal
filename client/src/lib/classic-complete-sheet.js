// Which visits keep the complete sheet's earlier layout (owner 2026-12-21: the field-clarity changes are "throughout for
// every service ... except for WDO and pre-treatment"). The WDO and slab certificates have their own form; this also
// catches a termite pretreatment on the regular sheet and either one on the full form. Bora-Care is not one of them.
const CLASSIC_KEYS = new Set(['wdo_inspection', 'termite_slab_pretreat', 'termite_pretreatment']);
const CLASSIC_NAME_RE = /\bwdo\b|\bwood[- ]destroying\b|\bpre[- ]?(?:treat|slab)/i;

export function keepsClassicCompleteSheet(service) {
  const key = String(service?.completionProfile?.serviceKey || service?.routedServiceKey || service?.serviceKey || '').toLowerCase();
  const name = String(service?.serviceType || service?.service_type || '');
  if (/bora[-_ ]?care/i.test(`${key} ${name}`)) return false;
  return CLASSIC_KEYS.has(key) || CLASSIC_NAME_RE.test(name);
}
