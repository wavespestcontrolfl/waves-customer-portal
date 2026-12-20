// What the lead's Add appointment form opens with: the service the caller asked for, matched to the catalog.
// A call lead stores a composed label ("Lawn + Tree & Shrub + Mosquito Control Service"), and a catalog row can
// itself hold a " + " ("Lawn + Tree & Shrub").

// Services a composed label appends after its main service. Mirror of primaryServiceInterest in
// server/utils/lead-service-interest: splitting on every " + " would cut "Lawn + Tree & Shrub" down to "Lawn".
const APPENDED_SERVICES = new Set([
  "pest control service", "lawn care service", "tree & shrub care service", "mosquito control service",
  "termite service", "termite inspection", "rodent control service", "wildlife control service",
  "wdo inspection service", "bed bug treatment", "palm injection", "bee / wasp nest removal service",
  "rodent exclusion", "flea control service",
]);

function rowNamesService(row, wanted) {
  return [row.name, row.short_name, row.service_key].filter(Boolean).some((value) => {
    const name = value.toLowerCase();
    // A stored label can be longer than its row ("Bee / Wasp Nest Removal Service"). Only a single service may match
    // that way: a composed label would match the row of a later service before its own.
    return name.includes(wanted) || (!wanted.includes(" + ") && name.length >= 8 && wanted.includes(name));
  });
}

// The longest leading part of the label that names a catalog row.
function matchCatalogService(interest, services) {
  const parts = interest.split(" + ").map((part) => part.trim()).filter(Boolean);
  for (let count = parts.length; count > 0; count -= 1) {
    const wanted = parts.slice(0, count).join(" + ").toLowerCase();
    const row = services.find((service) => rowNamesService(service, wanted));
    if (row) return row;
  }
  return null;
}

function primaryServiceLabel(interest) {
  let label = interest.trim();
  for (;;) {
    const at = label.lastIndexOf(" + ");
    if (at === -1 || !APPENDED_SERVICES.has(label.slice(at + 3).trim().toLowerCase())) return label;
    label = label.slice(0, at).trim();
  }
}

export function leadAppointmentDraft(lead, services) {
  const interest = lead.service_interest || "";
  const row = matchCatalogService(interest, services);
  return {
    leadId: lead.id,
    date: "",
    time: "",
    serviceId: row ? row.id : "",
    serviceType: row ? row.name : primaryServiceLabel(interest),
    technicianId: "",
    notes: "",
  };
}
