/** What kind of visit a service name is. No other module is loaded here, so a card or a screen can ask cheaply. */

// Ordered: the first matching rule wins, so a narrower rule sits above the
// broader one it would otherwise fall into.
// A car job (vehicle_german_roach / vehicle_roach_addon) is not household roach
// work: prep.cockroach tells the customer to empty kitchen cabinets, and the
// cockroach sequence is home advice. Its own tag has no automation case in
// onServiceScheduled, so the car job gets no prep email, prep text or sequence
// enrollment (codex #6162 r1 P1). Admin Schedule books any active catalog row,
// and both names carry "vehicle" and "roach".
const APPOINTMENT_TYPE_RULES = [
  { tag: 'wdo_inspection', label: 'WDO Inspection', test: (s) => ['wdo', 'wood destroying', 'real estate inspection'].some((k) => s.includes(k)) },
  { tag: 'termite_inspection', label: 'Termite Inspection', test: (s) => s.includes('termite inspection') },
  { tag: 'vehicle_roach', label: 'Vehicle Roach Treatment', test: (s) => s.includes('vehicle') && s.includes('roach') },
  { tag: 'german_roach', label: 'German Roach Treatment', test: (s) => s.includes('german') || (s.includes('roach') && s.includes('interior')) },
  { tag: 'cockroach', label: 'Cockroach Treatment Service', test: (s) => s.includes('roach') },
  { tag: 'bed_bug', label: 'Bed Bug Treatment Service', test: (s) => s.includes('bed bug') },
  { tag: 'flea', label: 'Flea Treatment', test: (s) => s.includes('flea') },
  { tag: 'tent_fumigation', label: 'Tent Fumigation', test: (s) => s.includes('fumigat') || s.includes('tent') },
  { tag: 'termite_treatment', label: 'Termite Treatment', test: (s) => s.includes('termite') && !s.includes('inspect') && !s.includes('monitor') },
  { tag: 'rodent_exclusion', label: 'Rodent Exclusion', test: (s) => s.includes('rodent') && s.includes('exclusion') },
  { tag: 'mosquito', label: 'Mosquito Treatment', test: (s) => s.includes('mosquito') },
  { tag: 'lawn', label: 'Lawn Care', test: (s) => s.includes('lawn') || s.includes('turf') },
  { tag: 'tree_shrub', label: 'Tree & Shrub', test: (s) => s.includes('tree') || s.includes('shrub') },
  { tag: 'pest_general', label: 'Pest Control', test: (s) => s.includes('pest') },
];

function classifyAppointmentType(serviceType) {
  const s = (serviceType || '').toLowerCase();
  const rule = APPOINTMENT_TYPE_RULES.find((r) => r.test(s));
  return rule ? { tag: rule.tag, label: rule.label } : { tag: 'general', label: 'General Service' };
}

// Whether a visit of this kind sends a prep guide the first time it is booked (sendPrepFor in appointment-tagger.js).
function hasPrepGuide(serviceType) {
  return ['german_roach', 'cockroach', 'bed_bug', 'flea'].includes(classifyAppointmentType(serviceType).tag);
}

module.exports = { classifyAppointmentType, hasPrepGuide };
