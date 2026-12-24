// The full completion form's "Application method" list: the ways that fit the product, by the same rule
// as the Complete service sheets (shared/application-method.cjs).
import { methodsForProduct } from "@application-method";

const METHODS = [
  { value: "perimeter_spray", label: "Perimeter spray" },
  { value: "broadcast_spray", label: "Broadcast spray" },
  { value: "spot_treatment", label: "Spot treatment" },
  { value: "granular_broadcast", label: "Granular" },
  { value: "soil_drench", label: "Soil drench" },
  { value: "bait_placement", label: "Bait" },
  { value: "station_check", label: "Station check" },
  { value: "fog_ulv", label: "Fog/ULV" },
  { value: "foliar_spray", label: "Foliar spray" },
  { value: "trunk_injection", label: "Trunk injection" },
  { value: "pin_stream", label: "Pin stream" },
];
// Pest visits that treat the yard or a mound, not just the house.
const YARD_PEST = /\b(?:ticks?|fleas?|fire\s*ants?)\b/i;

function linesOf(line, serviceType) {
  // The lawn sheets send a perimeter spray here ("Perimeter spray? Use Full form."), so it stays.
  if (line === "lawn") return ["lawn", "pest"];
  if (line === "termite" || line === "rodent" || YARD_PEST.test(serviceType)) return ["specialty"];
  return [line];
}

/** The choices to list; the row's current method always shows, and an unknown product keeps every method. */
export function fullFormMethods(product, { line, serviceType = "", current = "" }) {
  const fits = linesOf(line, serviceType).map((name) => methodsForProduct(product, name));
  if (fits.some((fit) => !fit)) return METHODS;
  const shown = new Set([...fits.flat(), current]);
  return METHODS.filter((choice) => shown.has(choice.value));
}
