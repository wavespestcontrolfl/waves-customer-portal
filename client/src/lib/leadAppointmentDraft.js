// What the lead's Add appointment form opens with: the service the caller asked for, matched to the catalog.
// A call lead stores a composed label ("Lawn + Tree & Shrub + Mosquito Control Service"), and a catalog row can
// itself hold a " + " ("Lawn + Tree & Shrub").
import { etDateString } from "./timezone";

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

// The server refuses a visit that ends after 8 PM (scheduling/window-rules.js). 6 AM is where the reschedule popup starts.
const FIRST_START_HOUR = 6;
const DAY_END_MINUTES = 20 * 60;

// The start times the chosen service can take.
export function appointmentStartTimes(serviceId, services) {
  const service = services.find((row) => String(row.id) === String(serviceId));
  const minutes = Number(service?.default_duration_minutes) || 60;
  const times = [];
  for (let hour = FIRST_START_HOUR; hour * 60 + minutes <= DAY_END_MINUTES; hour += 1) {
    times.push({ value: `${String(hour).padStart(2, "0")}:00`, label: `${hour % 12 || 12}:00 ${hour >= 12 ? "PM" : "AM"}` });
  }
  return times;
}

// The form with another service. A start time the new service is too long for is dropped, not sent.
export function withAppointmentService(form, serviceId, services, lead) {
  const service = services.find((row) => String(row.id) === String(serviceId));
  const fits = appointmentStartTimes(serviceId, services).some((time) => time.value === form.time);
  return {
    ...form,
    serviceId,
    serviceType: service ? service.name : lead.service_interest || "",
    time: fits ? form.time : "",
  };
}

// The time the caller asked for, as the call reader writes it: Eastern wall clock, "2026-12-29T09:00". Anything vaguer, a day
// gone by, or a start the service cannot take opens blank.
const ASKED_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?$/;
function askedTime(lead, serviceId, services) {
  let extracted = lead.extracted_data || {};
  if (typeof extracted === "string") {
    try { extracted = JSON.parse(extracted) || {}; } catch { extracted = {}; }
  }
  const [, date, time] = ASKED_TIME.exec(String(extracted.preferred_date_time || "").trim()) || [];
  if (!date || date < etDateString()) return { date: "", time: "" };
  const fits = appointmentStartTimes(serviceId, services).some((start) => start.value === time);
  return { date, time: fits ? time : "" };
}

// `lead` is the lead as the form opened. The list refreshes behind the popup: if someone else books this lead meanwhile,
// saving must be refused as a stale view, never sent as a repeat visit.
export function leadAppointmentDraft(lead, services) {
  const interest = lead.service_interest || "";
  const row = matchCatalogService(interest, services);
  return {
    leadId: lead.id,
    lead,
    ...askedTime(lead, row ? row.id : "", services),
    serviceId: row ? row.id : "",
    serviceType: row ? row.name : primaryServiceLabel(interest),
    technicianId: "auto",
    notes: "",
  };
}

const person = (match = {}) => match.name || "(unnamed)";

// Books the visit: `submit(choice)` sends the form, `confirm` asks. Returns the booking, or null when the answer was no.
// An email match is no proof of who owns the account, so joining a customer and making a second one each need their own
// yes. Every other refusal, a technician's "an admin must book it" included, goes to the caller as it is.
export async function bookLeadAppointment(submit, confirm) {
  const code = (error) => error?.code;
  let refused;
  try {
    return await submit({});
  } catch (error) {
    if (!["EMAIL_MATCH_CONFIRM", "EMAIL_MATCH_AMBIGUOUS"].includes(code(error))) throw error;
    refused = error;
  }
  let question = "Create a separate new customer for this lead instead?";
  if (code(refused) === "EMAIL_MATCH_CONFIRM") {
    const match = refused.match || {};
    if (await confirm(
      `This lead's email matches existing customer ${person(match)} (${match.emailMasked || "email hidden"}). Attach this booking as an additional property on their account?`,
      { title: "Customer found", confirmLabel: "Attach to customer" },
    )) return submit({ attachToAccountId: match.accountId });
  } else {
    const list = (refused.candidates || []).map((row) => `${person(row)} (${row.emailMasked || "email hidden"})`).join("\n");
    question = `This lead's email matches customers in several accounts:\n${list}\n\nCreate a separate new customer instead? To attach to one of them, book from that customer's record.`;
  }
  if (!(await confirm(question, { title: "New customer", confirmLabel: "Create customer" }))) return null;
  const separate = { attachToAccountId: null, createSeparateAccount: true };
  try {
    return await submit(separate);
  } catch (error) {
    if (code(error) !== "PHONE_MATCH_CONFIRM") throw error;
    const match = error.match || {};
    if (!(await confirm(
      `A customer with this phone already exists (${person(match)}, ${match.phoneMasked || "phone hidden"}). Create a separate customer anyway?`,
      { title: "Phone already on file", confirmLabel: "Create customer" },
    ))) return null;
    return submit({ ...separate, ignorePhoneMatch: true });
  }
}
