'use strict';

// EPA-registered liquid azoxystrobin + propiconazole fungicides (~0.52 lb azoxystrobin +
// ~0.87 lb propiconazole per gallon; annual max 8.1 gal/ac = 23.75 fl oz/1,000 sq ft/yr).
//
// - Headway Fungicide (EPA 100-1216, accepted 2026-04-03): legal in handheld/backpack sprayers
//   up to 0.615 fl oz/gal (3.0 fl oz in 5.0 gal per 1,000 sq ft); 15 mph ground-boom wind cap.
// - Quali-Pro Strobe Pro SC (EPA 53883-418, accepted 2026-08-17): approved by owner 2026-12-18 as
//   Headway's one-jug backpack generic substitute; legal in handheld landscape-turf sprayers up to
//   0.62 fl oz/gal (3.0 fl oz in 5.0 gal per 1,000 sq ft; 2.4 fl oz in 4-gal FlowZone = 800 sq ft);
//   15 mph ground-boom wind cap.
// - AzProp Select Fungicide (EPA 89442-41, accepted 2025-11-10): BLOCKED for backpack/handheld
//   landscape turf (0.6 fl oz/acre handheld cap; 10 mph ground-boom wind cap), included ONLY in
//   AZOXY_PROP_LIQUID_EPAS so any historical application still counts toward the shared annual cap.
const HEADWAY_LIQUID_EPA = '100-1216';
const STROBE_PRO_SC_EPA = '53883-418';
const AZPROP_SELECT_EPA = '89442-41';
// Minimum carrier (gal/1,000 sq ft) at the 3.0 fl oz/1k rate to stay <= 0.62 fl oz/gal handheld cap
// (3.0 fl oz / 5 gal = 0.60 fl oz/gal; 2.4 fl oz in a 4-gal FlowZone covers 800 sq ft).
const AZOXY_PROP_HANDHELD_MIN_CARRIER_GAL = 5;
const STROBE_PRO_HANDHELD_MAX_FL_OZ_PER_GAL = 0.62;

const TAKE_ALL_BACKPACK_LEGAL_EPAS = Object.freeze([HEADWAY_LIQUID_EPA, STROBE_PRO_SC_EPA]);
const AZOXY_PROP_LIQUID_EPAS = Object.freeze([HEADWAY_LIQUID_EPA, STROBE_PRO_SC_EPA, AZPROP_SELECT_EPA]);

const LIQUID_HEADWAY_NAME_RE = /\b(?:headway|strobe\s*pro)\b(?!\s*(?:g\b|granular\b))/i;
const LIQUID_HEADWAY_ONLY_RE = /\bheadway\b(?!\s*(?:g\b|granular\b))/i;
const LIQUID_STROBE_PRO_RE = /\bstrobe\s*pro\b(?!\s*(?:g\b|granular\b))/i;

const cleanEpa = (product) => String(product?.epa_reg_number ?? product?.epaRegNumber ?? '').trim();
const productLabel = (product) => String(product?.name || product?.product_name || product?.productName || product?.protocolProductName || '');

// True when a catalog/plan product is a legal liquid azoxystrobin+propiconazole Take-All product
// (Headway Fungicide or Quali-Pro Strobe Pro SC). Checks EPA registration first whenever present
// so granular formulations (Headway G 100-1378, Strobe Pro G 53883-440) and handheld-blocked
// AzProp Select (89442-41) never match.
function isTakeAllAzoxyPropProduct(product) {
  if (!product) return false;
  const epa = cleanEpa(product);
  if (epa) return TAKE_ALL_BACKPACK_LEGAL_EPAS.includes(epa);
  return LIQUID_HEADWAY_NAME_RE.test(productLabel(product));
}

function isHeadwayLiquidProduct(product) {
  if (!product) return false;
  const epa = cleanEpa(product);
  if (epa) return epa === HEADWAY_LIQUID_EPA;
  return LIQUID_HEADWAY_ONLY_RE.test(productLabel(product));
}

function isStrobeProLiquidProduct(product) {
  if (!product) return false;
  const epa = cleanEpa(product);
  if (epa) return epa === STROBE_PRO_SC_EPA;
  return LIQUID_STROBE_PRO_RE.test(productLabel(product));
}

module.exports = {
  HEADWAY_LIQUID_EPA,
  STROBE_PRO_SC_EPA,
  AZPROP_SELECT_EPA,
  AZOXY_PROP_HANDHELD_MIN_CARRIER_GAL,
  STROBE_PRO_HANDHELD_MAX_FL_OZ_PER_GAL,
  TAKE_ALL_BACKPACK_LEGAL_EPAS,
  AZOXY_PROP_LIQUID_EPAS,
  isTakeAllAzoxyPropProduct,
  isHeadwayLiquidProduct,
  isStrobeProLiquidProduct,
};
