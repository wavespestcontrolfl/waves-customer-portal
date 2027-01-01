// Which selections price WITHOUT the home / lot footprint, so the estimator may generate them
// before a property lookup (or with no square feet). The policy, in one table:
//   - the services below are each priced from their own inputs (bed bug from its treatment
//     scope, powderpost beetles from the infested room or wall, pre-slab from slab sq ft, Bora-Care from attic/raw-wood sq ft or surface linear
//     ft, recurring foam from drill points and cadence, bed weed control from the bed square feet, the mosquito misting system from
//     its nozzle / riser layout, a vehicle's cockroach treatment at one flat price), and only when they are the ONLY selected service;
//   - area add-ons alone (a web sweep takes no area; a tiered add-on carries its own treated
//     area), which isAreaAddOnOnly reads from the add-on list.
import { isAreaAddOnOnly } from "./areaAddOns";

export const FOOTPRINT_FREE_ONLY_SERVICES = Object.freeze(["BEDBUG", "POWDERPOST_BEETLE", "PRESLAB", "BORACARE", "FOAM_RECURRING", "BED_WEED_CONTROL", "MOSQUITO_MISTING", "FIRE_ANT", "TICK_CONTROL", "PLUGGING", "VEHICLE_ROACH"]);

export function isFootprintFreeSelection(selectedServices, areaAddOns) {
  const selected = Array.isArray(selectedServices) ? selectedServices : [];
  const onlyOneOfTheTable = selected.length === 1 && FOOTPRINT_FREE_ONLY_SERVICES.includes(selected[0]);
  return onlyOneOfTheTable || isAreaAddOnOnly(selected, areaAddOns);
}
