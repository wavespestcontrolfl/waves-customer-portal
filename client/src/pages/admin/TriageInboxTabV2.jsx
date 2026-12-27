// admin-ui-standard: v1
import React, { useState, useEffect, useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import {
  ActionFeedback,
  Badge,
  Button,
  buttonStyles,
  Card,
  CardBody,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Textarea,
  cn,
  useConfirmDialog,
} from "../../components/ui";
import AdminLink from "../../components/admin/AdminLink";
import AuthenticatedCallAudio from "../../components/admin/AuthenticatedCallAudio";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import HeldLinesPanel, { HeldLinesChip, useHeldLines } from "./HeldLinesPanel";
import { fmtMoney } from "../../lib/money";
import { formatPhone } from "../../lib/formatPhone";

const STATUS_TABS = [
  { key: "open", label: "Open" },
  { key: "in_progress", label: "Active" },
  { key: "resolved", label: "Resolved" },
  { key: "dismissed", label: "Dismissed" },
];

// What the reviewer can mark wrong on a Deny. Kept in sync with the server
// whitelist in routes/admin-triage.js (WRONG_FIELDS).
const WRONG_FIELD_OPTIONS = [
  { key: "name", label: "Name" },
  { key: "address", label: "Address" },
  { key: "service", label: "Service" },
  { key: "scheduling", label: "Date / time" },
  { key: "consent", label: "SMS consent" },
  { key: "spam_status", label: "Spam vs legit" },
  { key: "routing", label: "Routing (wrong call)" },
];

// Human-readable labels for the deterministic + model triage reasons.
const REASON_LABELS = {
  additional_recording: "Second recording arrived — listen and adopt",
  customer_creation_failed: "Customer record failed to save",
  lead_creation_failed: "Lead failed to save",
  out_of_service_area: "Out of service area",
  missing_service_address: "Missing address",
  address_unverifiable: "Address unverifiable",
  address_unverified: "Address unverified",
  address_validation_unavailable: "Address check unavailable",
  low_confidence_address: "Low-confidence address",
  ambiguous_scheduling: "Ambiguous scheduling",
  reschedule_or_cancel: "Reschedule / cancel",
  cancellation_request: "Cancellation request",
  caller_not_authorized: "Caller not authorized",
  hoa_common_area_requires_approval: "HOA common-area (needs approval)",
  commercial_requires_quote: "Commercial (needs quote)",
  prior_complaint_unresolved: "Prior complaint",
  low_extraction_confidence: "Low extraction confidence",
  spam_or_wrong_number: "Spam / wrong number",
  caller_phone_missing: "Caller phone missing",
  callback_number_needed: "Caller ID isn't theirs — need a callback number",
  text_number_differs: "Caller's line can't get texts — fix the phones",
  do_not_contact_requested: "Do not contact",
  after_hours_emergency: "After-hours emergency",
  name_email_mismatch: "Name / email mismatch",
  not_confirmed: "Time not confirmed",
  booking_long_drive: "Long drive",
  confirmed_without_start_time: "Confirmed, no start time",
  low_confidence: "Low confidence",
  address_recovered: "Address recovered — read back",
  on_file_house_number_conflict: "House number differs from record — confirm",
  email_unverified: "Email spelled — read back",
  email_invalid: "Email couldn't be captured",
  secondary_contact_captured: "Second contact named — confirm",
  missing_first_name: "First name missing — get it",
  family_account_candidates: "Caller may match an account — confirm, then link",
  name_spelling_differs: "Caller spelled their name — check it",
  new_number_booking: "Booked from a new number — confirm it",
  call_prepay_choice: "Caller chose annual prepay — accept the estimate",
  call_phone_yes: "Call booked a visit on an open estimate",
  property_role_confirm: "Property roles",
  unresolved_billing_party: "Third-party payer not linked",
  reschedule_link_promise: "Promised reschedule link",
  attached_booking_followup_unbooked: "Follow-up visit not booked — book by hand",
};

// Human-readable occupancy names for property-role proposal rows.
const OCCUPANCY_LABELS = {
  owner_occupied: "owner-occupied",
  family_occupied: "family-occupied",
  rental_investment: "rental",
  commercial: "commercial",
  seasonal: "seasonal",
  vacant: "vacant",
  unknown: "unknown",
};
const occupancyLabel = (v) => OCCUPANCY_LABELS[v] || v || "unknown";

// A renter's card says why approval did not hold the booking (server: call-renter-booking.js
// RENTER_CARD_LEAD), so its own text comes ahead of the call's summary, which it already includes.
const RENTER_CARD_START = "The renter agreed this time with staff";
function cardSynopsis({ summary, lead_synopsis: lead, call_summary: call }) {
  if (summary?.startsWith(RENTER_CARD_START)) return summary;
  return lead || call || summary || "No summary available.";
}

// Correction evidence the call processor attaches to address/email review
// items (as-heard value, recovered/candidate values, and the exact question
// to ask on the callback). payload is jsonb — object from pg, string if a
// route ever serializes it.
function parsePayload(payload) {
  if (!payload) return null;
  if (typeof payload === "object") return payload;
  try { return JSON.parse(payload); } catch { return null; }
}

// A card's visit link must stay inside the admin app (navigation only — not an API call).
const ADMIN_LINK_PATTERN = /^\/admin\//;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isOpenState = (s) => s === "open" || s === "in_progress";

const RESOLVE_ONLY_LABELS = {
  attached_booking_followup_unbooked: "Follow-up booked",
  text_number_differs: "Phones are updated",
};

// text_number_differs (no-text line): the calling line, the number the caller gave (nothing is sent
// to it), and the account phone. The account phone is the customer's LIVE phone from the list query,
// never the snapshot taken at the call; the snapshot shows only when it differs.
function textNumberRows(p, livePhone) {
  if (p.ani_phone === undefined) return [];
  const atCall = p.customer_phone_at_call && p.customer_phone_at_call !== livePhone ? p.customer_phone_at_call : null;
  return [
    { label: "What the caller said", value: p.note },
    { label: "Called from (calls)", value: p.ani_phone || "unknown" },
    { label: "Texts go to", value: p.text_phone || "no number given — ask for one" },
    { label: "Account phone now", value: livePhone || "no primary phone" },
    atCall && { label: "Account phone at the call", value: atCall },
  ];
}

export function ConfirmEvidence({ payload, reasonCode = null, openCustomerIds = null, livePhone }) {
  const p = parsePayload(payload);
  if (!p) return null;
  // A missing-first-name task is owed on EVERY customer it lists (payload.customer_ids; a
  // pre-list card's scalar customer_id is one), not the call's current link: a relink must
  // not send the office to edit some other account.
  // The server resolves each listed customer to the record to open (a merged-away one opens
  // its survivor); older responses fall back to the ids on the card.
  const firstNameCustomerIds = reasonCode === "missing_first_name"
    ? [...new Set((Array.isArray(openCustomerIds) ? openCustomerIds
      : Array.isArray(p.customer_ids) ? p.customer_ids : [p.customer_id])
      .map((id) => String(id || "")).filter((id) => UUID_PATTERN.test(id)))]
    : [];
  const emailCandidates = Array.isArray(p.email_candidates) ? p.email_candidates : [];
  const addressCandidates = Array.isArray(p.address_candidates) ? p.address_candidates : [];
  // secondary_contact arrives in the V2 nested shape (name_full / phone_e164)
  // from the deterministic-flags insert or the flat shape (phone) from the
  // processor's payload-rich insert — render either.
  const sc = p.secondary_contact && typeof p.secondary_contact === "object" ? p.secondary_contact : null;
  const fmtContact = (c) =>
    [
      c.name_full || [c.first_name, c.last_name].filter(Boolean).join(" ") || null,
      c.role && c.role !== "unknown" ? `(${c.role.replace(/_/g, " ")})` : null,
      c.phone || c.phone_e164 || null,
      c.email || null,
    ].filter(Boolean).join(" · ")
      + (c.wants_notifications === true ? " — caller asked they get notifications" : "");
  const scValue = sc ? fmtContact(sc) : "";
  // 1.4.0 multi-party calls: every ADDITIONAL named party after the first —
  // without these rows the office could only see them in raw JSON.
  const extraContacts = Array.isArray(p.secondary_contacts)
    ? p.secondary_contacts.slice(1).filter((c) => c && typeof c === "object")
    : [];
  const rows = [
    firstNameCustomerIds.length > 0 && { label: "Add first name on", value: firstNameCustomerIds.length > 1 ? "the customers linked to this task" : "the customer linked to this task" },
    scValue && { label: "Second contact", value: scValue },
    // GATE_CALL_PREPAY_CHOICE: the plan the caller chose on the call (the server adds it only with the gate on).
    p.scheduling_window?.billing_choice === "annual_prepay" && { label: "Billing", value: "Caller chose annual prepay" },
    p.scheduling_window?.billing_choice === "per_application" && { label: "Billing", value: "Caller chose to pay per application" },
    ...extraContacts.map((c, i) => ({ label: i === 0 ? "Also named" : `Also named (${i + 2})`, value: fmtContact(c) })),
    // 1.4.0 contract: this flag means a 4th+ party exists BEYOND the captured
    // three — without a row the card looks complete and nobody re-listens.
    p.other_parties_mentioned === true && { label: "More parties", value: "Caller named more people than captured — re-listen to the call" },
    // shared_phone_ambiguous: the office adjudicates WHICH customer this call
    // belongs to — without the candidate names they'd have to search the
    // number by hand (the payload already carries them).
    Array.isArray(p.candidates) && p.candidates.length > 0 && {
      label: "Shared phone",
      value: p.candidates.map((c) => c.name || `Customer ${String(c.id).slice(0, 8)}`).join(" · ")
        + (Number(p.share_count) > p.candidates.length ? ` (+${Number(p.share_count) - p.candidates.length} more)` : ""),
    },
    ...textNumberRows(p, livePhone),
    // caller_phone_not_on_file: the mismatching caller number IS the card —
    // the header prefers the linked customer's on-file phone, so without
    // these rows the office sees the on-file identity but never the number
    // it's being asked to verify (or save to the account).
    p.caller_phone && { label: "Caller dialed from", value: p.caller_phone },
    p.caller_phone && p.matched_customer_name && { label: "Linked to", value: p.matched_customer_name },
    // "On file" only makes sense on the phone-mismatch card (matched customer
    // present) — the dropped-call card also carries caller_phone but has no
    // account to compare against.
    p.caller_phone && p.matched_customer_name && { label: "On file", value: p.on_file_phone || "no primary phone" },
    // call_dropped_mid_intake: whether the automated address-request text
    // went out, so the office knows to watch for a reply vs. call back cold.
    // A suppression block (DNC / wrong number) must NEVER render as "call
    // them back" — surface the block so the office checks the record first.
    p.address_request_sms && {
      label: "Address text",
      value: (() => {
        const outcome = String(p.address_request_sms);
        const code = p.address_request_sms_code ? String(p.address_request_sms_code) : "";
        if (outcome === "sent") return "sent — watch for their reply";
        // Every recipient-terminal verdict the service can emit: STOP-list
        // suppressions, per-purpose/SMS opt-outs, explicit no-consent, DNC,
        // wrong number, provider opt-out (21610). Checked BEFORE the
        // undelivered rendering — a delayed 21610 bounce is an opt-out, not
        // a "call them back".
        // Specific opt-out/DNC codes only — a bare SUPPRESS match would also
        // catch SUPPRESSED_NON_MOBILE (landline), which means "SMS can't
        // reach them, CALL them", the opposite instruction.
        const DNC_RE = /SUPPRESSED_MANUAL|SUPPRESSED_OPT_OUT|SUPPRESSED_PROVIDER|SUPPRESSED_WRONG|SUPPRESSED_OTHER|OPTED_OUT|OPT_OUT|NO_CONSENT|NO_MARKETING|DNC|WRONG_NUMBER/i;
        if (outcome === "undelivered" && !DNC_RE.test(code)) return "text never arrived — call them back";
        if (DNC_RE.test(code) || DNC_RE.test(outcome)) {
          return `blocked (${(code || outcome).replace(/_/g, " ").toLowerCase()}) — do NOT contact; check the record first`;
        }
        return `not sent (${outcome.replace(/_/g, " ")}${code ? `: ${code}` : ""}) — call them back`;
      })(),
    },
    // The unit ask is meaningless without the building it is about — a
    // condo/townhome address that validated as a real premise but with no
    // unit designator.
    p.unit_ask_building?.street_line_1 && {
      label: "Unit needed for",
      value: [
        p.unit_ask_building.street_line_1,
        p.unit_ask_building.city,
        p.unit_ask_building.postal_code,
      ].filter(Boolean).join(", "),
    },
    // The customer answered the approval-gated unit text: the reply lands
    // HERE only (no CRM write), so the reviewer must see it beside the ask
    // to give the card its human verdict.
    p.customer_reply_unit && {
      label: "Customer replied",
      value: `${p.customer_reply_unit} (by text${p.customer_reply_at ? ` ${new Date(p.customer_reply_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET` : ""}) — confirm and enter it on the record`,
    },
    // House-number disagreement: the validated call address beside the
    // record's street so the reviewer picks a number, not just "confirm".
    // When Address Validation CORRECTED the number, the caller's own words
    // are shown as the evidence and the validated line as the correction.
    p.stated_street && {
      label: p.spoken_street ? "Caller said" : "Caller stated",
      value: p.spoken_street
        ? `${p.spoken_street} — validated as ${p.stated_unit ? `${p.stated_street}, ${p.stated_unit}` : p.stated_street}`
        : (p.stated_unit ? `${p.stated_street}, ${p.stated_unit}` : p.stated_street),
    },
    // …and the whole on-file door too: Accept means the entire saved
    // address is right, so a differing saved unit must be visible.
    // A recovery task books at its PRESERVED requested premise when that
    // differs from the primary on file (a cleared dispute whose stated
    // address is a saved secondary property) — codex r36 P1.
    p.skipped_reason && p.scheduling_window?.requested_address?.street_line_1 && {
      label: "Book at",
      value: [p.scheduling_window.requested_address.street_line_1, p.scheduling_window.requested_address.street_line_2, p.scheduling_window.requested_address.city, p.scheduling_window.requested_address.postal_code].filter((v) => String(v || "").trim()).join(", "),
    },
    // …and on the RECOVERY task Accept files (stated_street deliberately
    // removed, on_file_address kept as the address to book / apply).
    (p.stated_street || p.skipped_reason) && (p.on_file_address?.address_line1 || p.on_file_street) && {
      label: "On file",
      value: [p.on_file_address?.address_line1 || p.on_file_street, p.on_file_address?.address_line2].filter((v) => String(v || "").trim()).join(", "),
    },
    // Accept here means "the address on file is right" — adopting the
    // caller's number is a record edit, after which the card closes itself.
    p.stated_street && { label: "To resolve", value: (p.scheduling_window?.status === "confirmed" || p.scheduling_status === "confirmed")
      ? "Accept = the address on file is correct (a booking task is then filed for the confirmed appointment). Accept judges the WHOLE call — every other open card on it resolves too, so review those first. If the caller's number is right, edit the customer's address to it and book the appointment; the card closes once both are done."
      : "Accept = the address on file is correct. Accept judges the WHOLE call — every other open card on it resolves too, so review those first. If the caller's number is right, edit the customer's address to it; the card closes once the record matches." },
    // A promised follow-up (visit 2) the dispute hold kept from being
    // booked with the primary — book both, not just the recovered primary.
    p.follow_up_plan && (p.follow_up_plan.scheduled_date || p.follow_up_plan.window_start) && {
      label: "Promised follow-up",
      value: `Visit 2 was promised${p.follow_up_plan.scheduled_date ? ` for ${String(p.follow_up_plan.scheduled_date).slice(0, 10)}` : ""}${p.follow_up_plan.window_start ? ` at ${String(p.follow_up_plan.window_start).slice(0, 5)}` : ""} — book it with the primary appointment.`,
    },
    // Street-level address hold: the visit is booked pending on the address the
    // lead typed into their web form (Google matched only the street). It is
    // settled by the visit itself, so the card shows what to confirm and where.
    p.street_level_address && p.address_on_file && { label: "Form address", value: `${p.address_on_file} — Google matched the street only` },
    p.street_level_address && p.visit_when && { label: "Visit", value: p.visit_when },
    p.street_level_address && { label: "To resolve", value: "Confirm, correct, or cancel the visit to close this." },
    // A same-call visit the dispute retained on the caller's number: the
    // work is to correct THAT appointment's address, not to book another.
    // …after a DENIED call the visit is to be cancelled or reviewed, never
    // corrected and kept (the server's own summary says so).
    p.retained_service_id && {
      label: "Retained visit",
      value: p.skipped_reason === "retained_visit_review_after_denial"
        ? `Visit ${p.retained_service_id}${p.retained_scheduled_date ? ` on ${String(p.retained_scheduled_date).slice(0, 10)}` : ""} is still scheduled on the caller-stated number after the call was denied — cancel it or review it; do not correct its address.`
        : `Visit ${p.retained_service_id}${p.retained_scheduled_date ? ` on ${String(p.retained_scheduled_date).slice(0, 10)}` : ""} was kept on the caller-stated number — correct its address; do not book a second appointment.`,
    },
    p.address_as_heard && { label: "Heard", value: p.address_as_heard },
    p.address_recovered && { label: "Matched to", value: p.address_recovered },
    !p.address_recovered && addressCandidates.length > 0 && { label: "Did you mean", value: addressCandidates.join(" · ") },
    p.email_as_heard && { label: "Heard", value: p.email_as_heard },
    emailCandidates.length > 0 && {
      label: emailCandidates.length === 1 ? "Likely" : "Candidates",
      value: emailCandidates.map((c) => `${c.value}${typeof c.confidence === "number" ? ` (${Math.round(c.confidence * 100)}%)` : ""}`).join(" · "),
    },
    // One bounce-reverify card can cover SEVERAL bounced addresses from the
    // same call — each verified one gets its own heard/candidates/read-back
    // rows, or the office only ever sees the primary's.
    ...(Array.isArray(p.additional_reverifications) ? p.additional_reverifications : []).flatMap((r) => [
      r.email_as_heard && { label: "Also bounced", value: r.email_as_heard },
      Array.isArray(r.email_candidates) && r.email_candidates.length > 0 && {
        label: r.email_candidates.length === 1 ? "Likely" : "Candidates",
        value: r.email_candidates.map((c) => `${c.value}${typeof c.confidence === "number" ? ` (${Math.round(c.confidence * 100)}%)` : ""}`).join(" · "),
      },
      r.confirmation_question && { label: "Then ask", value: `“${r.confirmation_question}”` },
    ]),
    // Quarantine-arbiter findings: without these rows the operator sees only
    // the original ambiguous candidates and re-does the DNS/ownership work
    // the arbiter already did.
    p.arbiter?.verdict && {
      label: "Arbiter",
      value: `${String(p.arbiter.verdict).replace(/_/g, " ")}`
        + (typeof p.arbiter.confidence === "number" ? ` (${Math.round(p.arbiter.confidence * 100)}%)` : "")
        + (p.arbiter.chosen_value ? ` → ${p.arbiter.chosen_value}` : "")
        + (p.arbiter.reasoning ? ` — ${p.arbiter.reasoning}` : ""),
    },
    Array.isArray(p.arbiter?.eliminated) && p.arbiter.eliminated.length > 0 && {
      label: "Ruled out",
      value: p.arbiter.eliminated.map((e) => `${e.value}${e.reason ? ` (${e.reason})` : ""}`).join(" · "),
    },
    Array.isArray(p.arbiter?.domain_evidence) && p.arbiter.domain_evidence.length > 0 && {
      label: "DNS",
      value: p.arbiter.domain_evidence.map((d) =>
        `${d.domain}: ${d.deliverable === true ? "deliverable" : d.deliverable === false ? "no mail records" : "unverified"}`
      ).join(" · "),
    },
  ].filter(Boolean);
  if (!rows.length && !p.confirmation_question) return null;
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      <div className="text-14 text-ink-tertiary font-medium mb-1">Confirm before dispatch</div>
      {rows.map((r) => (
        <div key={`${r.label}-${r.value}`} className="text-14 text-ink-secondary">
          <span className="text-ink-tertiary">{r.label}:</span> {r.value}
        </div>
      ))}
      {p.confirmation_question && (
        <div className="text-14 text-zinc-900 mt-1">Ask: “{p.confirmation_question}”</div>
      )}
      {p.street_level_address && typeof p.visit_link === "string" && ADMIN_LINK_PATTERN.test(p.visit_link) && (
        <a href={p.visit_link} className="inline-block mt-1 text-14 font-medium text-zinc-900 underline">Open visit</a>
      )}
      {firstNameCustomerIds.map((id, i) => (
        <AdminLink key={id} href={`/admin/customers?customerId=${id}`} className="mt-1 mr-3 inline-flex min-h-11 items-center text-14 font-medium text-zinc-900 underline">
          {firstNameCustomerIds.length > 1 ? `Open customer ${i + 1}` : "Open customer"}
        </AdminLink>
      ))}
    </div>
  );
}

// family_account_candidates (suggest-only): who called, who they named, and each live account with that
// name. The "Open customer" links reuse the customer_ids shape (the server resolves a merged-away
// candidate to its survivor in openCustomerIds). Staff confirm, then link the call with the relink action.
// Roles the Attach action may file (server list: ATTACH_ROLES in call-family-name-link.js).
const ATTACH_ROLE_OPTIONS = [
  ["family_member", "Family member"], ["spouse_partner", "Spouse or partner"], ["tenant", "Tenant"], ["landlord", "Landlord"],
  ["home_buyer", "Home buyer"], ["home_seller", "Home seller"], ["property_manager", "Property manager"],
  ["real_estate_agent", "Real estate agent"], ["other", "Other"],
];

export function FamilyEvidence({ payload, openCustomerIds = null, canAttach = false, canNewCustomer = false, busy = false, onAttach, onNewCustomer }) {
  const p = parsePayload(payload);
  const [role, setRole] = useState(null);
  if (!p) return null;
  const ids = [...new Set((openCustomerIds || p.customer_ids || []).map(String).filter((id) => UUID_PATTERN.test(id)))];
  const candidates = p.holder_candidates || [];
  const chosenRole = role || p.caller_role || "other";
  const rows = [
    ["Caller", p.caller_name && [p.caller_name, p.caller_phone && `calling from ${p.caller_phone}`, p.caller_callback_phone && `callback ${p.caller_callback_phone}`]],
    ["Named", [p.account_holder_name]],
    ...candidates.map((c, i) => [i ? `Account (${i + 1})` : "Account", [c.name, c.city, c.matched_phone && `has the number ${c.matched_phone}`, c.address_matches === true && "address matches"]]),
    ["More", [p.more_accounts === true && "more accounts share this name — search by name"]],
    ["Next", [p.reason]],
  ].map(([label, parts]) => [label, [].concat(parts || []).filter(Boolean).join(" · ")]).filter(([, value]) => value);
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      <div className="text-14 text-ink-tertiary font-medium mb-1">Confirm before linking</div>
      {p.question && <div className="text-14 font-medium text-zinc-900 mb-1">{p.question}</div>}
      {rows.map(([label, value]) => (
        <div key={`${label}-${value}`} className="text-14 text-ink-secondary">
          <span className="text-ink-tertiary">{label}:</span> {value}
        </div>
      ))}
      {ids.map((id, i) => (
        <AdminLink key={id} href={`/admin/customers?customerId=${id}`} className="mt-1 mr-3 inline-flex min-h-11 items-center text-14 font-medium text-zinc-900 underline">
          {ids.length > 1 ? `Open customer ${i + 1}` : "Open customer"}
        </AdminLink>
      ))}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {canAttach && (
          <label className="flex items-center gap-1.5 text-14 text-ink-secondary">
            Role
            <select value={chosenRole} onChange={(e) => setRole(e.target.value)} className="h-11 rounded-md border-hairline border-zinc-200 bg-white px-2 text-16 text-zinc-900">
              {ATTACH_ROLE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        )}
        {canAttach && candidates.map((c) => (
          <Button key={c.id} size="sm" variant="primary" disabled={busy}
            title="Adds the caller to this customer's contacts and links the call. Nothing is sent to them."
            onClick={() => onAttach(c.id, chosenRole)}>
            {candidates.length > 1 ? `Attach as contact to ${c.name}` : "Attach as contact"}
          </Button>
        ))}
        {canNewCustomer && (
          <Button size="sm" variant="primary" disabled={busy}
            title="Closes this card and reprocesses the call, which creates the customer record."
            onClick={onNewCustomer}>
            New customer
          </Button>
        )}
      </div>
    </div>
  );
}

// call_prepay_choice (GATE_CALL_PREPAY_CHOICE, admin only): the caller chose annual prepay on a call the pipeline booked. The server reads
// what the tap can do right now (callPrepay: can_accept, amount, message), so this screen holds no second copy of the eligibility rule.
// The tap runs the same accept the New appointment form runs; the invoice it creates is a DRAFT that is not sent, and the
// customer gets no message (the server files no card for a termite estimate, whose accept can send one).
const prepayMoney = (n) => (Number.isFinite(Number(n)) ? `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.replace(/\.00$/, "") : null);

export function CallPrepayEvidence({ payload, callPrepay, isOpenView, isAdmin, busy, onAcceptPrepay }) {
  // The facts the card was filed with (the sweep always writes them; a malformed payload shows only the choice).
  const p = parsePayload(payload) || {};
  // What the server read now (call_prepay): the amount, the plan the tap's terms token covers, and whether the
  // tap can run. The facts the card was filed with stand in until it is read.
  const live = callPrepay || {};
  const amount = prepayMoney(live.amount ?? p.invoice_total);
  const plan = live.plan || p;
  const rows = [
    ["Caller chose", "Annual prepay"],
    ["Plan", [plan.service_type, plan.cadence && String(plan.cadence).replace(/_/g, " "), plan.covered_visits && `${plan.covered_visits} visits a year`].filter(Boolean).join(" · ")],
    ["First visit", plan.first_visit_date],
    ["Invoice", amount && `${amount} (a draft; it is not sent)`],
  ].filter(([, value]) => value);
  // What the tap area shows, decided once: nothing on a closed card, the admin-only note, the server's
  // refusal message, or the button.
  const tap = !isOpenView ? null : !isAdmin ? "admin" : live.can_accept ? "accept" : "refused";
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      <div className="text-14 text-ink-tertiary font-medium mb-1">Confirm before accepting</div>
      {rows.map(([label, value]) => (
        <div key={`${label}-${value}`} className="text-14 text-ink-secondary">
          <span className="text-ink-tertiary">{label}:</span> {value}
        </div>
      ))}
      {tap === "admin" && <div className="mt-1 text-14 text-ink-tertiary">Accepting needs an admin.</div>}
      {tap === "refused" && live.message && <div className="mt-1 text-14 text-zinc-900">{live.message}</div>}
      {tap === "accept" && (
        <Button size="sm" variant="primary" className="mt-2" disabled={busy} onClick={onAcceptPrepay}
          title="Accepts the customer's estimate as annual prepay. Creates a draft invoice that is not sent. The customer gets no text or email.">
          {busy ? "Accepting…" : `Accept as annual prepay${amount ? ` (${amount})` : ""}`}
        </Button>
      )}
    </div>
  );
}

// call_phone_yes (GATE_CALL_PHONE_YES_ACCEPT, admin only): a call booked a pest visit while the customer had an open
// estimate, and nothing accepted the estimate. The card says what the call reader heard: the caller's yes in their own
// words, or "No yes heard" (the sweep keeps it current). The shadow line is what an automatic accept would have done
// when the card was filed. An open card shows the tap below the evidence (PhoneYesTap).
export function PhoneYesEvidence({ payload, isOpenView, isAdmin, busy, phoneYes, tapFor, onAcceptPhoneYes }) {
  const p = parsePayload(payload) || {};
  // The card's one estimate, or (with more than one open) each estimate sent before the call.
  const estimateIds = p.estimate_id ? [p.estimate_id] : (Array.isArray(p.estimate_ids) ? p.estimate_ids.filter(Boolean) : []);
  const saidAt = p.yes_at
    ? `${new Date(p.yes_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`
    : null;
  // Why there is no yes, when the reason is more than "none heard" (a later cancel, an annual choice, a tenant's word).
  const noYes = p.no_yes_reason && p.no_yes_reason !== "no_yes_heard" && p.no_yes_message ? `No yes heard. ${p.no_yes_message}` : "No yes heard";
  const heard = p.yes_heard === true ? ["Caller said yes to pay per application", saidAt].filter(Boolean).join(" · ")
    : p.yes_rechecking === true ? "The call with the yes is being read again" : noYes;
  // Accepted, but the visit the call booked is still unlinked: the card stays until the visit is linked.
  const openHeading = p.estimate_accepted === true
    ? "An estimate on this card is accepted. The visit this call booked is not linked to it yet" : "The estimate is not accepted yet";
  const rows = [
    ["On the call", heard],
    ["Caller's words", p.yes_heard === true && p.caller_words ? `\u201c${p.caller_words}\u201d` : null],
    ["Auto would accept (when filed)", p.auto_would_accept === true ? "Yes" : ["No.", p.auto_message].filter(Boolean).join(" ")],
  ].filter(([, value]) => value);
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      {/* A closed card (resolved, or dismissed when the estimate was accepted) shows its evidence as history. */}
      <div className="text-14 text-ink-tertiary font-medium mb-1">{isOpenView ? openHeading : "Card closed. What it showed while open"}</div>
      {rows.map(([label, value]) => (
        <div key={label} className="text-14 text-ink-secondary">
          <span className="text-ink-tertiary">{label}:</span> {value}
        </div>
      ))}
      {estimateIds.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-3">
          {estimateIds.map((id, n) => (
            <AdminLink key={id} href={`/admin/estimates?estimateId=${encodeURIComponent(id)}`} className="inline-block text-14 font-medium text-zinc-900 underline">
              {estimateIds.length === 1 ? "Open the estimate" : `Open estimate ${n + 1}`}
            </AdminLink>
          ))}
        </div>
      )}
      {/* A closed card offers nothing. */}
      {isOpenView && (
        <PhoneYesTap estimateIds={estimateIds} isAdmin={isAdmin} busy={busy} phoneYes={phoneYes} tapFor={tapFor} onAcceptPhoneYes={onAcceptPhoneYes} />
      )}
    </div>
  );
}

// The tap on an open call_phone_yes card. The server reads what the tap can do right now (can_accept, visit_date,
// message, the plan and its notes), so this screen holds no copy of the rule. The list carries no tap state: a card the
// list marks for an admin (tapFor, the card's list row: call_phone_yes_tap) asks the server when it shows, and again on
// each list load (a new row). phoneYes, when given, is that state already read. The tap runs the office's own accept, as Mark accepted does: the visit the call booked
// becomes the plan's first visit, and the customer gets what Mark accepted sends (the membership email, if the customer
// can get email: the sender skips a customer with no address or email turned off).
function PhoneYesTap({ estimateIds, isAdmin, busy, phoneYes, tapFor, onAcceptPhoneYes }) {
  const tapUrl = tapFor?.call_phone_yes_tap ? `/admin/triage/${tapFor.id}/call-phone-yes` : null;
  const [read, setRead] = useState(null);
  useEffect(() => {
    if (phoneYes || !tapUrl || !isAdmin) return undefined;
    let gone = false;
    setRead({ loading: true });
    adminFetch(tapUrl)
      .then((state) => { if (!gone) setRead(state || {}); })
      .catch(() => { if (!gone) setRead({ can_accept: false, message: "The estimate could not be read just now. Reload and try again." }); });
    return () => { gone = true; };
  }, [phoneYes, tapUrl, tapFor, isAdmin]);
  const live = phoneYes || read || {};
  // No button: one line says why (not an admin, the read in flight, or the server's reason), or nothing.
  if (!isAdmin || !live.can_accept) {
    const why = !isAdmin ? "Accepting needs an admin." : live.loading ? "Checking what the tap can do…" : live.message;
    return why ? <div className="mt-1 text-14 text-ink-secondary">{why}</div> : null;
  }
  // A card that names more than one estimate says which one the tap accepts (the server checks it is one of them).
  const at = estimateIds.map(String).indexOf(String(live.estimate_id));
  const which = estimateIds.length > 1 && at >= 0 ? `It accepts estimate ${at + 1}. ` : "";
  // The plan and its per-visit price as the accept bills them (the accept refuses any other price), then the notes read
  // now, not at filing: the estimate's prices changed after its last delivery or it was sent again after the yes
  // (terms_note), and the membership fee this accept does not bill (fee_note: completion holds the first visit while it
  // is owed).
  const notes = [live.plan && `${live.plan} at ${fmtMoney(live.per_visit)} a visit.`, live.terms_note, live.fee_note].filter(Boolean);
  return (
    <>
      <div className="mt-1 text-14 text-ink-secondary">
        {`${which}The visit on ${live.visit_date} becomes the plan's first visit, and the plan's next visits are booked. The customer gets what Mark accepted sends: the membership email, if the customer can get email. No text goes out.`}
      </div>
      {notes.map((note) => <div key={note} className="mt-1 text-14 text-zinc-900">{note}</div>)}
      <Button size="sm" variant="primary" className="mt-2" disabled={busy} onClick={() => onAcceptPhoneYes?.(live.preview_token || null)}
        title="Accepts the customer's estimate as pay per application, as Mark accepted does, and books the plan from the visit this call booked.">
        {busy ? "Accepting…" : "Accept as pay per application"}
      </Button>
    </>
  );
}

// name_spelling_differs (advisory): every spelling the caller gave that differs from the saved name, each
// with the caller turn it came from. The card text names the first; `also` lists any other field.
export function NameSpellingEvidence({ payload, openCustomerIds = null }) {
  const p = parsePayload(payload);
  if (!p?.spelled_value) return null;
  const all = [p, ...(Array.isArray(p.also) ? p.also : [])].filter((d) => d && d.spelled_value);
  // The record the spelling was compared against (the filing-time customer, resolved to its live merge
  // survivor by the server), never the call's current link.
  const ids = [...new Set((Array.isArray(openCustomerIds) ? openCustomerIds : Array.isArray(p.customer_ids) ? p.customer_ids : [])
    .map((id) => String(id || "")).filter((id) => UUID_PATTERN.test(id)))];
  const against = p.compared_against?.name
    ? `${p.compared_against.name} (${p.compared_against.source === "customer" ? "customer record" : "name heard on this call"})`
    : null;
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      <div className="text-14 text-ink-tertiary font-medium mb-1">Check the name</div>
      {p.card_text && <div className="text-14 text-zinc-900 mb-1">{p.card_text}</div>}
      {against && <div className="text-14 text-ink-secondary"><span className="text-ink-tertiary">Compared against:</span> {against}</div>}
      {all.map((d) => (
        <div key={`${d.field}-${d.spelled_value}`} className="text-14 text-ink-secondary">
          <span className="text-ink-tertiary">{String(d.field || "name").replace(/_/g, " ")}:</span>{" "}
          caller spelled {d.spelled_value}; record says {d.saved_value}
          {d.quote ? ` — “${d.quote}”` : ""}
        </div>
      ))}
      {ids.map((id, i) => (
        <AdminLink key={id} href={`/admin/customers?customerId=${id}`} className="mt-1 mr-3 inline-flex min-h-11 items-center text-14 font-medium text-zinc-900 underline">
          {ids.length > 1 ? `Open customer ${i + 1}` : "Open customer"}
        </AdminLink>
      ))}
    </div>
  );
}

// new_number_booking: the visit a caller booked from a number not on file. Confirm saves the number on the account;
// Remove takes it off and keeps the visit. The server refuses Resolve and Dismiss until one of them is done.
export function NewNumberEvidence({ payload, tapFor, openCustomerIds = null, isOpenView, isAdmin, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();
  const p = parsePayload(payload);
  if (!p?.card_text) return null;
  const id = [...(openCustomerIds || p.customer_ids || [])].map(String).find((v) => UUID_PATTERN.test(v));
  const settle = (action) => {
    setBusy(true);
    setError(null);
    adminFetch(`/admin/triage/${tapFor.id}/settle-number`, { method: "POST", body: JSON.stringify({ action, expected_updated_at: tapFor.updated_at }) })
      .then(() => onChanged())
      .catch((err) => setError(err?.message || "That did not save. Try again."))
      .finally(() => setBusy(false));
  };
  const remove = async () => {
    if (await confirm(`Remove ${formatPhone(p.caller_phone)} from this account?\n\nThe visit stays booked. This call cannot book from that number again.`, { confirmLabel: "Remove number" })) settle("unlink");
  };
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
      <div className="text-14 text-zinc-900 mb-1">{p.card_text}</div>
      <div className="text-14 text-ink-secondary"><span className="text-ink-tertiary">New number:</span> {formatPhone(p.caller_phone)}</div>
      {id && (
        <AdminLink href={`/admin/customers?customerId=${id}`} className="mt-1 inline-flex min-h-11 items-center text-14 font-medium text-zinc-900 underline">Open customer</AdminLink>
      )}
      {isOpenView && isAdmin && !p.unlinked && (
        <div className="mt-2 flex flex-wrap gap-2">
          {id && <Button size="sm" variant="primary" disabled={busy} onClick={() => settle("confirm")}>Confirm number</Button>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={remove}>Remove number</Button>
        </div>
      )}
      {confirmDialog}
      {error && <div className="mt-1 text-14 text-alert-fg">{error}</div>}
    </div>
  );
}

// The shared evidence panel plus the one-tap "Save to notes" (admin, open cards only). The SERVER decides
// which cards qualify (can_save_contact_note on the list item: one person, not a message recipient or
// payer, a usable phone or email), so this screen holds no second copy of that rule.
function SecondContactEvidence({ payload, reasonCode, isOpenView, isAdmin, canSave, busy, onSave }) {
  return (
    <>
      <ConfirmEvidence payload={payload} reasonCode={reasonCode} />
      {isOpenView && isAdmin && canSave && (
        <Button size="sm" variant="primary" className="mt-2" disabled={busy} onClick={onSave}
          title="Adds this person to the customer's notes. They do not get messages.">
          {busy ? "Saving…" : "Save to notes"}
        </Button>
      )}
    </>
  );
}

// Reason -> evidence component for the cards that do not use the shared ConfirmEvidence panel.
// A call-booked visit that adds a long drive: the time the customer agreed to is kept, so the card names who drives and closer times.
export function LongDriveEvidence({ payload }) {
  const p = parsePayload(payload);
  if (!p?.drive_warning) return null;
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2 text-14 text-ink-secondary">
      <div className="text-zinc-900">{p.drive_warning}</div>
      {(p.closer_times || []).map((time) => <div key={time}><span className="text-ink-tertiary">Closer:</span> {time}</div>)}
    </div>
  );
}

const EVIDENCE_BY_REASON = { booking_long_drive: LongDriveEvidence, family_account_candidates: FamilyEvidence, name_spelling_differs: NameSpellingEvidence, secondary_contact_captured: SecondContactEvidence, call_prepay_choice: CallPrepayEvidence, call_phone_yes: PhoneYesEvidence, new_number_booking: NewNumberEvidence };

// Cards settled by their own Resolve / Dismiss, never by an Accept / Deny call verdict (the server 400s
// /verdict on each). The verdict badge is not shown on them.
const NO_VERDICT_REASONS = new Set([
  "property_role_confirm", "reschedule_link_promise", "attached_booking_followup_unbooked",
  "missing_first_name", "family_account_candidates", "on_file_house_number_conflict",
  "auto_booking_skipped_after_approval", "text_number_differs", "name_spelling_differs", "call_prepay_choice", "call_phone_yes",
  "unresolved_billing_party", "new_number_booking",
]);
// …of which these are an owed capture on the customer record or the office's link: Resolve is admin-only.
const ADMIN_RESOLVE_REASONS = new Set(["missing_first_name", "family_account_candidates", "name_spelling_differs", "call_prepay_choice", "call_phone_yes", "unresolved_billing_party", "new_number_booking"]);

// A Resolve the server refused with an instruction (the first name is still missing, the visit is still held)
// says what to do. Only a moved version means the card changed.
const conflictText = (err) => (err.code && err.code !== "STALE_CARD_VERSION"
  ? err.message : "This card changed since it loaded — review the refreshed card before marking it handled.");

function reasonLabel(code) {
  if (!code) return "Needs review";
  return REASON_LABELS[code] || code.replace(/_/g, " ");
}

function timeAgo(ts) {
  if (!ts) return "";
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function callerName(item) {
  const full = [item.first_name, item.last_name].filter(Boolean).join(" ").trim();
  if (full) return full;
  const phone = item.customer_phone || item.from_phone || item.to_phone;
  return phone || "Unknown caller";
}

function parseWrongFields(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try { return JSON.parse(raw) || []; } catch { return []; }
}

function isSmsPropertyRoleItem(item) {
  return Boolean(item?.sms_log_id) || Array.isArray(parsePayload(item?.payload)?.additional_property_proposals);
}

// Pending property-role proposals on a property_role_confirm card: what the
// call classified, current → proposed, so the office can judge the apply
// without re-listening. Payload shape: property-role-proposals.js.
export function PropertyRoleEvidence({ item, payload, draft, isOpenView, isAdmin, busy, onChange, onApply }) {
  if (item && isSmsPropertyRoleItem(item)) {
    return (
      <SmsAdditionalPropertiesForm
        itemId={item.id}
        payload={item.payload}
        draft={draft}
        isOpenView={isOpenView}
        isAdmin={isAdmin}
        busy={busy}
        onChange={onChange}
        onApply={onApply}
      />
    );
  }
  const p = parsePayload(payload ?? item?.payload);
  const proposals = Array.isArray(p?.property_role_proposals) ? p.property_role_proposals : [];
  if (!proposals.length) return null;
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2 flex flex-col gap-1.5">
      <div className="text-14 text-ink-tertiary font-medium">Proposed property changes</div>
      {proposals.map((pr, i) => (
        <div key={i} className="text-14 text-ink-secondary">
          {pr.kind === "primary_flip" ? (
            <>
              <span className="font-medium">{pr.new_primary_address || "New property"}</span>
              {" becomes the primary residence"}
              {pr.old_primary_address ? (
                <>
                  {"; "}
                  <span className="font-medium">{pr.old_primary_address}</span>
                  {" becomes "}
                  {occupancyLabel(pr.old_primary_occupancy) === "unknown"
                    ? "a secondary property"
                    : `a ${occupancyLabel(pr.old_primary_occupancy)} property`}
                  {". Pending visits stay pinned to it."}
                </>
              ) : "."}
            </>
          ) : (
            <>
              <span className="font-medium">{pr.address || "Property"}</span>
              {": "}
              {occupancyLabel(pr.current_occupancy)} → {occupancyLabel(pr.proposed_occupancy)}
            </>
          )}
          {pr.evidence && <span className="text-ink-tertiary italic"> — "{pr.evidence}"</span>}
        </div>
      ))}
    </div>
  );
}

const OCCUPANCY_OPTIONS = Object.keys(OCCUPANCY_LABELS);

function buildSmsPropertyDraft(proposals) {
  return {
    same_responsibility: false,
    addresses: proposals.map((pr) => ({
      quote: pr.quote || "",
      address_line1: pr.address_line1 || "",
      address_line2: pr.address_line2 || "",
      city: pr.city || "",
      state: String(pr.state || "").trim().toUpperCase(),
      zip: pr.zip || "",
      occupancy_type: OCCUPANCY_OPTIONS.includes(pr.occupancy_type) ? pr.occupancy_type : "unknown",
    })),
  };
}

// SMS additional-property proposals on a property_role_confirm card (sms-additional-properties.js):
// the server requires explicit address review + occupancy_type + same_responsibility confirmation.
export function SmsAdditionalPropertiesForm({ itemId, payload, draft, isOpenView, isAdmin, busy, onChange, onApply }) {
  const p = parsePayload(payload);
  const proposals = Array.isArray(p?.additional_property_proposals) ? p.additional_property_proposals : [];
  if (!proposals.length) return null;
  const current = draft && Array.isArray(draft.addresses) && draft.addresses.length === proposals.length
    ? draft
    : buildSmsPropertyDraft(proposals);

  const updateAddress = (index, field, value) => {
    const nextAddresses = current.addresses.map((addr, i) => (
      i === index ? { ...addr, [field]: field === "state" ? value.toUpperCase() : value } : addr
    ));
    onChange({ ...current, addresses: nextAddresses });
  };

  const canSubmit = current.same_responsibility === true && current.addresses.every((a) => (
    /^\d+[A-Za-z-]*\s+\S/.test(String(a.address_line1 || "").trim())
    && String(a.city || "").trim().length > 0
    && /^[A-Z]{2}$/.test(String(a.state || "").trim())
    && /^\d{5}(?:-\d{4})?$/.test(String(a.zip || "").trim())
    && OCCUPANCY_OPTIONS.includes(a.occupancy_type)
  ));

  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2 flex flex-col gap-2">
      <div className="text-14 text-ink-tertiary font-medium">Proposed additional service addresses (from SMS)</div>
      {p.sms_text && (
        <div className="text-14 text-ink-secondary italic">“{p.sms_text}”</div>
      )}
      {p.sender_requires_review && (
        <div className="text-14 text-alert-fg">
          Sender phone did not match the customer’s primary phone. Verify the conversation before applying.
        </div>
      )}
      {current.addresses.map((addr, i) => (
        <div key={i} className="rounded-sm border-hairline border-zinc-200 bg-white p-2 flex flex-col gap-1.5">
          {proposals[i]?.quote && (
            <div className="text-14 text-ink-tertiary italic">Quote: “{proposals[i].quote}”</div>
          )}
          {isOpenView && isAdmin ? (
            <div className="grid grid-cols-1 sm:grid-cols-6 gap-1.5">
              <input
                type="text"
                aria-label={`Address ${i + 1} street`}
                value={addr.address_line1}
                onChange={(e) => updateAddress(i, "address_line1", e.target.value)}
                placeholder="Street address"
                className="sm:col-span-3 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              />
              <input
                type="text"
                aria-label={`Address ${i + 1} unit`}
                value={addr.address_line2}
                onChange={(e) => updateAddress(i, "address_line2", e.target.value)}
                placeholder="Unit / Apt (optional)"
                className="sm:col-span-3 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              />
              <input
                type="text"
                aria-label={`Address ${i + 1} city`}
                value={addr.city}
                onChange={(e) => updateAddress(i, "city", e.target.value)}
                placeholder="City"
                className="sm:col-span-2 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              />
              <input
                type="text"
                aria-label={`Address ${i + 1} state`}
                maxLength={2}
                value={addr.state}
                onChange={(e) => updateAddress(i, "state", e.target.value)}
                placeholder="FL"
                className="sm:col-span-1 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              />
              <input
                type="text"
                aria-label={`Address ${i + 1} zip`}
                value={addr.zip}
                onChange={(e) => updateAddress(i, "zip", e.target.value)}
                placeholder="ZIP"
                className="sm:col-span-1 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              />
              <select
                aria-label={`Address ${i + 1} occupancy`}
                value={addr.occupancy_type}
                onChange={(e) => updateAddress(i, "occupancy_type", e.target.value)}
                className="sm:col-span-2 h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900"
              >
                {OCCUPANCY_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>{occupancyLabel(opt)}</option>
                ))}
              </select>
            </div>
          ) : (
            <div className="text-14 text-ink-secondary">
              {[addr.address_line1, addr.address_line2, addr.city, addr.state, addr.zip].filter(Boolean).join(", ")}
              {" · "}
              {occupancyLabel(addr.occupancy_type)}
            </div>
          )}
        </div>
      ))}
      {isOpenView && isAdmin && (
        <>
          <label className="flex items-start gap-2 text-14 text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              aria-label={`Confirm common responsibility for ${itemId}`}
              checked={!!current.same_responsibility}
              onChange={(e) => onChange({ ...current, same_responsibility: e.target.checked })}
              className="mt-0.5"
            />
            <span>I confirm these properties share common service and billing responsibility on this customer’s account.</span>
          </label>
          <div>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !canSubmit}
              onClick={() => onApply({
                same_responsibility: current.same_responsibility,
                addresses: current.addresses,
              })}
            >
              {busy ? "Applying…" : "Apply properties"}
            </Button>
          </div>
        </>
      )}
      {isOpenView && !isAdmin && (
        <div className="text-14 text-ink-tertiary">
          Applying additional properties needs an admin.
        </div>
      )}
    </div>
  );
}

// V1/V2 email disagreement (owner ruling 2026-09-25): the card carries two
// candidate spellings and no single confirmed address — Resolve/Accept
// refuse it server-side (EMAIL_DISAGREEMENT_UNCONFIRMED) until this form's
// "Confirm email" action satisfies it in-band. Controlled: draft state
// (which radio, the typed value) lives in the parent, keyed by item id, so
// multiple open disagreement cards never share a draft.
// typedConfirm (owner 2026-10-29): the server flags every
// email read-back card for an admin, and the same form confirms the held address
// or a typed correction in place.
export function EmailConfirmForm({ itemId, payload, draft, onChange, onConfirm, busy, typedConfirm = false }) {
  const p = parsePayload(payload);
  if (!p?.email_disagreement && !typedConfirm) return null;
  const candidates = p?.email_disagreement
    ? (Array.isArray(p.email_candidates) ? p.email_candidates : [])
    : (p?.email_release_target ? [{ value: p.email_release_target }] : []);
  const selected = draft?.selected || null;
  const typed = draft?.typed || "";
  const canConfirm = selected === "other" ? !!typed.trim() : !!selected;
  return (
    <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2 flex flex-col gap-2">
      <div className="text-14 text-ink-tertiary font-medium">Confirm the correct spelling</div>
      <div className="flex flex-col gap-1.5">
        {candidates.map((c, i) => (
          <label key={i} className="flex min-h-11 items-center gap-2 text-14 text-ink-secondary cursor-pointer">
            <input
              type="radio"
              name={`email-confirm-${itemId}`}
              checked={selected === c.value}
              onChange={() => onChange({ selected: c.value })}
            />
            {c.value}
          </label>
        ))}
        <label className="flex min-h-11 items-center gap-2 text-14 text-ink-secondary cursor-pointer">
          <input
            type="radio"
            name={`email-confirm-${itemId}`}
            checked={selected === "other"}
            onChange={() => onChange({ selected: "other" })}
          />
          Other:
          <input
            type="text"
            value={typed}
            onFocus={() => onChange({ selected: "other" })}
            onChange={(e) => onChange({ selected: "other", typed: e.target.value })}
            placeholder="type the correct address"
            className="h-11 px-2 rounded-md border-hairline border-zinc-200 bg-white text-16 text-zinc-900 flex-1 min-w-0"
          />
        </label>
      </div>
      <Button
        size="sm"
        variant="primary"
        disabled={busy || !canConfirm}
        onClick={() => onConfirm(selected === "other" ? typed.trim() : selected)}
      >
        {busy ? "Confirming…" : "Confirm email"}
      </Button>
    </div>
  );
}

function VerdictBadge({ verdict, wrongFields }) {
  if (!verdict) return null;
  if (verdict === "accept") return <Badge tone="strong">Accepted</Badge>;
  const fields = parseWrongFields(wrongFields);
  const labels = fields
    .map((f) => WRONG_FIELD_OPTIONS.find((o) => o.key === f)?.label || f)
    .join(", ");
  return <Badge tone="alert">Denied{labels ? ` · ${labels}` : ""}</Badge>;
}

// Word boundaries survive ("1 23rd Ave" is not "12 3rd Ave"). Same normalization the server's
// address-changed check applies (street-level-hold.js).
const normAddressLine = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// What the street-level hold's read-back dialog shows, from the list row. The visit's LIVE address
// (item.visit_address) and slot (the list refreshes payload.visit_when from the visit) win over what the
// card captured at booking: a correction or a move (SmartRebooker, an admin) after the card was filed
// changes them, and the confirm activates the CURRENT visit, so the office must never read back stale
// scheduling or address context.
export function holdReadBackView(item) {
  const payload = parsePayload(item?.payload) || {};
  const captured = payload.address_on_file || "";
  const live = item?.visit_address || "";
  return {
    address: live || captured || "Address on the visit",
    // Always show the LIVE address when there is one (it is what the confirm submits), labelled when
    // it differs from the one captured at booking.
    showCurrentLabel: !!live && normAddressLine(live) !== normAddressLine(captured),
    visitWhen: payload.visit_when || "",
    addressLoaded: !!live,
  };
}

// The actions of a Resolve-only card. A no-text line (text_number_differs) also gets its own
// "Line can get texts" button (with its own confirm), apart from Resolve (phones updated: the line
// stays blocked) and from the shared Dismiss (just closes the card).
function ResolveOnlyActions({ item, busy, onResolve, onLineCanText }) {
  return (
    <>
      <Button size="sm" variant="primary" disabled={busy} onClick={onResolve}>
        {busy ? "Saving…" : RESOLVE_ONLY_LABELS[item.reason_code]}
      </Button>
      {item.reason_code === "text_number_differs" && (
        <Button size="sm" variant="primary" disabled={busy} onClick={onLineCanText}>Line can get texts</Button>
      )}
    </>
  );
}

// On a card that is already closed (Resolve and Dismiss leave the hold in place), the same explicit
// release stays available so a line that turns out to get texts is never stranded.
function ClosedNoTextAction({ item, onLineCanText }) {
  if (item.reason_code !== "text_number_differs" || !["resolved", "dismissed"].includes(item.status)) return null;
  return (
    <div className="mt-2">
      <Button size="sm" variant="primary" onClick={onLineCanText}>Line can get texts</Button>
    </div>
  );
}

function LineCanTextDialog({ item, actioning, onClose, onConfirm }) {
  const busy = !!item && actioning === item.id;
  const line = item ? parsePayload(item.payload)?.ani_phone : null;
  return (
    <Dialog open={!!item} onClose={onClose} size="sm">
      {item && (
        <>
          <DialogHeader>
            <DialogTitle>Line can get texts: {callerName(item)}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="text-14 text-ink-secondary">
              Texts to {line || "the calling line"} will resume. Confirm only if you checked that this line can get texts.
            </p>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onConfirm(item)}>
              {busy ? "Saving…" : "Texts will resume"}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

function HoldConfirmDialog({ item, readBack, onReadBackChange, actioning, onClose, onConfirm }) {
  const view = holdReadBackView(item);
  const busy = !!item && actioning === item.id;
  return (
    <Dialog open={!!item} onClose={onClose} size="sm">
      {item && (
        <>
          <DialogHeader>
            <DialogTitle>Confirm address &amp; book: {callerName(item)}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="text-14 text-ink-secondary mb-2">
              Google matched only the street. Read this address back to the customer before confirming the visit:
            </p>
            <div className="text-14 font-medium text-zinc-900 mb-1">
              {view.showCurrentLabel && <span className="block text-14 font-medium text-ink-tertiary">Current visit address</span>}
              {view.address}
            </div>
            {view.visitWhen && <div className="text-14 text-ink-secondary mb-3">Visit: {view.visitWhen}</div>}
            {!view.addressLoaded && (
              <div className="text-14 text-alert-fg mb-2">The visit's current address did not load. Reload the inbox before confirming.</div>
            )}
            <label className="flex items-start gap-2 text-14 text-zinc-900">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={readBack}
                onChange={(e) => onReadBackChange(e.target.checked)}
              />
              <span>I read this address back to the customer.</span>
            </label>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!readBack || !view.addressLoaded || busy}
              onClick={() => onConfirm(item)}
            >
              {busy ? "Confirming…" : "Confirm & book"}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

// `isAdmin` is the server-verified role from the shell's Outlet context
// (CommunicationsPageV2 passes it; never localStorage). Admin-only actions
// (confirm-email 403s non-admin staff) hide for everyone else — hidden when
// absent/falsy so a caller that forgets it fails closed.
export default function TriageInboxTabV2({ isAdmin }) {
  const [mode, setMode] = useState("triage"); // 'triage' | 'auto_routed'
  const [status, setStatus] = useState("open");
  // Terminal tabs only: show just the cards the nightly sweep closed.
  const [autoOnly, setAutoOnly] = useState(false);
  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState({ open: 0, in_progress: 0, resolved: 0, dismissed: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [actioning, setActioning] = useState(null);
  const [dismissFor, setDismissFor] = useState(null); // triage item being dismissed (note dialog)
  const [lineCanTextFor, setLineCanTextFor] = useState(null); // no-text line card whose "Line can get texts" confirm is open
  const [confirmHoldFor, setConfirmHoldFor] = useState(null); // street-level address hold being confirmed (read-back dialog)
  const [holdReadBack, setHoldReadBack] = useState(false); // "I read this address back to the customer"
  const [denyFor, setDenyFor] = useState(null); // { item, kind } — field-picker dialog
  const [denyFields, setDenyFields] = useState([]);
  // Email-disagreement confirm form draft, keyed by item id — which
  // candidate (or "other") is selected, and the typed value for "other".
  const [emailConfirmDrafts, setEmailConfirmDrafts] = useState({});
  // SMS additional-property review drafts, keyed by `${item.id}:${item.updated_at || ""}`
  // so a refreshed card discards prior edits and confirmation state.
  const [smsPropertyDrafts, setSmsPropertyDrafts] = useState({});
  const loadSeqRef = useRef(0);
  const viewRef = useRef({ mode, status, autoOnly });
  viewRef.current = { mode, status, autoOnly };
  const held = useHeldLines({ onError: setError }); // "Held lines" panel (no-text lines still blocked for texts)

  const load = useCallback((nextMode, nextStatus, nextAutoOnly = false) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    setLoadError("");
    const terminal = nextStatus === "resolved" || nextStatus === "dismissed";
    const url = nextMode === "auto_routed"
      ? `/admin/triage/auto-routed`
      : `/admin/triage?status=${nextStatus}${terminal && nextAutoOnly ? "&source=auto" : ""}`;
    adminFetch(url)
      .then((d) => {
        if (seq !== loadSeqRef.current) return;
        setItems(d.items || []);
        if (d.counts) setCounts(d.counts);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== loadSeqRef.current) return;
        setLoadError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Failed to load.");
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    load(mode, status, autoOnly);
    return () => { loadSeqRef.current += 1; };
  }, [mode, status, autoOnly, load]);

  // Record a verdict (accept, or deny with fields). kind = 'triage' | 'auto_routed'.
  const recordVerdict = (item, kind, verdict, wrongFields, note) => {
    const busyKey = kind === "triage" ? item.id : item.call_log_id;
    setActioning(busyKey);
    const url = kind === "triage"
      ? `/admin/triage/${item.id}/verdict`
      : `/admin/triage/auto-routed/${item.call_log_id}/verdict`;
    adminFetch(url, {
      method: "POST",
      // expected_updated_at: version binding (enforced server-side for
      // house-number conflict cards) — a card refreshed since it was
      // rendered answers 409 instead of settling unseen evidence.
      body: JSON.stringify({
        verdict, wrong_fields: wrongFields || [], note: note || null, expected_updated_at: item.updated_at || null,
        // Auto-routed review: the decision this row DISPLAYS. The server checks it
        // is still the call's newest decision and answers 409 otherwise, so a
        // verdict never lands on a decision the reviewer did not see.
        ...(kind === "auto_routed" && item.route_decision_id
          ? { route_decision_id: item.route_decision_id, route_decision_revision: item.route_decision_revision || null }
          : {}),
      }),
    })
      .then(() => {
        setActioning(null);
        setDenyFor(null);
        setDenyFields([]);
        if (kind === "triage") {
          // The server decides which call siblings a verdict resolves. Reload
          // so proposals attached after this render remain visible too.
          load(mode, status);
        } else {
          // Auto-routed list keeps the row; just stamp the verdict locally.
          setItems((prev) => prev.map((i) =>
            i.call_log_id === item.call_log_id
              ? { ...i, feedback_verdict: verdict, feedback_wrong_fields: wrongFields || [] }
              : i));
        }
      })
      .catch((err) => {
        setActioning(null);
        // The card's evidence was refreshed since it rendered (a force
        // reprocess on a house-number conflict): reload so the operator
        // answers the CURRENT evidence, instead of resubmitting the same
        // stale version forever (codex #4666 r25 P2).
        if (err?.status === 409 && err?.code === 'STALE_CARD_VERSION') {
          setDenyFor(null);
          setDenyFields([]);
          load(mode, status, autoOnly);
          setError("This card's evidence changed since it loaded — review the refreshed card before answering.");
          return;
        }
        // The decision under this auto-routed row was refreshed since it loaded
        // (a reprocess): reload so the reviewer answers the CURRENT decision.
        if (err?.status === 409 && err?.code === 'STALE_ROUTE_DECISION') {
          setDenyFor(null);
          setDenyFields([]);
          load(mode, status, autoOnly);
          setError("This call was reprocessed since it loaded — review the refreshed decision before answering.");
          return;
        }
        // Any other 409 (a relinked call, a reschedule proposal on the
        // card) carries the server's own instruction — a reload would not
        // change it, so show the message rather than loop on it.
        if (err?.status === 409 && err?.message) {
          setDenyFor(null);
          setDenyFields([]);
          setError(err.message);
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Action failed — try again.");
      });
  };

  const closeHoldDialog = () => { setConfirmHoldFor(null); setHoldReadBack(false); };

  // Street-level address hold: the office reads the form address back to the customer, then
  // confirms the linked visit through the EXISTING admin status route (pending -> confirmed),
  // which runs the shared office-confirm activation (reminders, lead, card funnel, and the
  // resolution of this very card). Admin-only on the server too (technician tokens are refused).
  const confirmHold = (item) => {
    const visitId = parsePayload(item.payload)?.scheduled_service_id;
    if (!visitId) { setError("This hold has no linked visit — open the schedule instead."); return; }
    if (!item.visit_address) { setError("The visit's current address did not load — reload the inbox before confirming."); return; }
    setActioning(item.id);
    adminFetch(`/admin/dispatch/${visitId}/status`, {
      method: "PUT",
      // The address the dialog SHOWED: the server refuses (409 address_changed) if the visit's address
      // moved since, so a correction made meanwhile is never confirmed unseen.
      body: JSON.stringify({ status: "confirmed", expected_service_address: item.visit_address }),
    })
      .then(() => {
        setActioning(null);
        setConfirmHoldFor(null);
        setHoldReadBack(false);
        load(mode, status, autoOnly);
      })
      .catch((err) => {
        setActioning(null);
        setConfirmHoldFor(null);
        setHoldReadBack(false);
        setError(err?.status === 409 && err?.message ? err.message : isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Could not confirm the visit — try again.");
      });
  };

  const dismissItem = (item, note) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/dismiss`, {
      method: "PUT",
      // expected_updated_at: version binding for property-role cards — the
      // server 409s a dismissal judged on a since-refreshed payload.
      body: JSON.stringify({ note: note || null, expected_updated_at: item.updated_at }),
    })
      .then(() => {
        setActioning(null);
        setDismissFor(null);
        if (item.reason_code === "text_number_differs") held.refresh();
        setItems((prev) => prev.filter((i) => i.id !== item.id));
        setCounts((prev) => {
          const c = { ...prev };
          if (c[status] != null) c[status] = Math.max(0, c[status] - 1);
          if (c.dismissed != null) c.dismissed += 1;
          return c;
        });
      })
      .catch((err) => {
        setActioning(null);
        setDismissFor(null);
        // A street-level address hold still waiting on its visit carries the
        // server's own instruction (confirm, correct or cancel the visit).
        if (err?.status === 409 && err?.code === "STREET_LEVEL_HOLD_PENDING" && err?.message) {
          setError(err.message);
          return;
        }
        if (err?.status === 409) {
          load(mode, status);
          setError("This card changed since it loaded — review the refreshed proposals before dismissing.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Action failed — try again.");
      });
  };

  const dismissRescheduleProposal = (item) => {
    setActioning(item.id);
    adminFetch(`/admin/call-recordings/proposals/${item.id}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ expected_at: item.updated_at }),
    })
      .then(() => {
        setActioning(null);
        setItems((prev) => prev.filter((i) => i.id !== item.id));
        setCounts((prev) => ({
          ...prev,
          [status]: Math.max(0, (prev[status] || 0) - 1),
          dismissed: (prev.dismissed || 0) + 1,
        }));
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409) {
          load(mode, status);
          setError("This card changed since it loaded — review the refreshed proposals before dismissing.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Action failed — try again.");
      });
  };

  // Resolve a single item WITHOUT a call verdict — the action for
  // email_bounce_reverify cards, which aren't judgments on the call and are
  // rejected by the /verdict endpoint. Removes only the clicked row.
  const resolveItem = (item, extra, onDone) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/resolve`, {
      method: "PUT",
      body: JSON.stringify({ expected_updated_at: item.updated_at, ...extra }),
    })
      .then((res) => {
        setActioning(null);
        if (onDone) onDone(res);
        // The open Held lines panel shows this card's state and the line's hold: refresh it too.
        if (item.reason_code === "text_number_differs") held.refresh();
        setItems((prev) => prev.filter((i) => i.id !== item.id));
        setCounts((prev) => {
          const c = { ...prev };
          if (c[status] != null) c[status] = Math.max(0, c[status] - 1);
          if (c.resolved != null) c.resolved += 1;
          return c;
        });
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409) {
          load(mode, status, autoOnly);
          setError(conflictText(err));
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Action failed — try again.");
      });
  };

  // "Line can get texts": on an open card it resolves the card and releases the hold; on a card that
  // is already closed it only releases the hold (then reloads the list).
  // The server can keep the hold (an open "not my number" card on the same call): the card still
  // closes, but the inbox must say the line is still blocked instead of "texts will resume".
  const lineCanGetTexts = (item) => {
    const reportDeferred = (res) => {
      if (res?.callback_number?.release === 'deferred' || (res?.callback_number && res.callback_number.disclaimed_number_hold !== 'cleared')) {
        setError(res.callback_number.message || "The line stays blocked for texts: resolve this call's other card first.");
      }
    };
    // A held-lines row always takes this path (open or closed card): the server releases either way,
    // and the inbox list plus the panel both reload.
    if (isOpenState(item.status) && !item.held) { resolveItem(item, { line_can_get_texts: true }, reportDeferred); return; }
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/resolve`, {
      method: "PUT",
      body: JSON.stringify({ expected_updated_at: item.updated_at, line_can_get_texts: true, ...(item.line_e164 ? { line_e164: item.line_e164 } : {}) }),
    })
      .then((res) => {
        setActioning(null);
        // Reload first: load() clears the error banner, so the deferred message must be set after it.
        load(mode, status, autoOnly);
        held.refresh();
        reportDeferred(res);
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409) {
          load(mode, status, autoOnly);
          held.refresh();
          // NO_TEXT_LINE_NOT_HELD: someone released that line first; the server's own sentence says so.
          setError(err.code === "NO_TEXT_LINE_NOT_HELD" && err.message ? err.message : "This card changed since it loaded — review the refreshed card first.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Action failed — try again.");
      });
  };

  // One-click apply for a property_role_confirm card — executes the parked
  // occupancy/primary-residence (call) or additional-property (SMS) proposals
  // server-side and resolves the card.
  const applyPropertyRoles = (item, extraPayload = null) => {
    const draftKey = `${item.id}:${item.updated_at || ""}`;
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/apply-property-roles`, {
      method: "POST",
      // Version binding: the server 409s if the card's proposals were
      // refreshed (force-reprocess) after this list render — the click
      // must apply exactly what was displayed.
      body: JSON.stringify({
        expected_updated_at: item.updated_at,
        ...(extraPayload || {}),
      }),
    })
      .then(() => {
        setActioning(null);
        setSmsPropertyDrafts((prev) => {
          if (!Object.hasOwn(prev, draftKey)) return prev;
          const next = { ...prev };
          delete next[draftKey];
          return next;
        });
        // Reload using the CURRENT active view (not the closure captured when
        // Apply was clicked) so switching tabs while Apply is pending never
        // overwrites the new tab with cards from the old one.
        const v = viewRef.current;
        load(v.mode, v.status, v.autoOnly);
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409) {
          const v = viewRef.current;
          load(v.mode, v.status, v.autoOnly);
          setError(err?.message || "This card changed since it loaded — review the refreshed proposals before applying.");
          return;
        }
        if ((err?.status === 400 || err?.status === 403) && err?.message) {
          setError(err.message);
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Apply failed — try again.");
      });
  };

  // Files the one person a second-contact card names in the customer's notes
  // (not a message recipient) and resolves the card server-side. Version-bound
  // like the other card actions: a card refreshed since it was displayed is a 409.
  const saveContactNote = (item) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/save-contact-note`, {
      method: "POST",
      body: JSON.stringify({ expected_updated_at: item.updated_at }),
    })
      .then(() => { setActioning(null); load(mode, status); })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409) {
          load(mode, status);
          setError(err.message || "This card changed since it loaded — review it and try again.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : err?.status === 400 ? err.message : "Save failed — try again.");
      });
  };

  // Family-account card actions. Attach files the caller in the account's first free contact slot and
  // links the call; New customer closes the card and reprocesses the call. Both are version-bound like the other
  // card actions: a card refreshed since it was displayed is a 409.
  const familyCardAction = (item, path, body, failText) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/${path}`, {
      method: "POST",
      body: JSON.stringify({ ...body, expected_updated_at: item.updated_at }),
    })
      .then((res) => {
        setActioning(null);
        load(mode, status);
        // New customer closes the card first, then reprocesses the call: say so when the reprocess did not run, or
        // nobody knows the customer was not created.
        if (res?.reprocess && !res.reprocess.customer_created) {
          setError("The card is closed, but no customer was created: the call was not reprocessed, or the pass found nothing to create one from. Reprocess the call from its recording, or add the customer by hand.");
        }
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409 || err?.status === 400) {
          load(mode, status);
          setError(err.message || "This card changed since it loaded — review it and try again.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : failText);
      });
  };
  // GATE_CALL_PREPAY_CHOICE: Accept as annual prepay. Version-bound like the other card actions; the server refuses with a plain
  // message (estimate already accepted, no longer eligible, visit gone) and changes nothing.
  const acceptCallPrepay = (item) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/accept-call-prepay`, {
      method: "POST",
      // preview_token: the terms this card shows; a price or visit change since the list loaded is refused.
      body: JSON.stringify({ expected_updated_at: item.updated_at, preview_token: item.call_prepay?.preview_token || null }),
    })
      .then((res) => {
        setActioning(null);
        load(mode, status);
        if (Array.isArray(res?.warnings) && res.warnings.length) setError(res.warnings.join(" "));
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409 || err?.status === 400) {
          load(mode, status);
          setError(err.message || "This card changed since it loaded — review it and try again.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Accept failed — try again.");
      });
  };
  // GATE_CALL_PHONE_YES_ACCEPT: Accept as pay per application. Version-bound like the other card actions; the server refuses
  // with a plain message (estimate already accepted, visit moved, another estimate open) and changes nothing.
  const acceptCallPhoneYes = (item, previewToken) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/accept-call-phone-yes`, {
      method: "POST",
      // preview_token: the estimate and the visit this card shows; an edit or a reschedule since the card read it is refused.
      body: JSON.stringify({ expected_updated_at: item.updated_at, preview_token: previewToken || null }),
    })
      .then((res) => {
        setActioning(null);
        load(mode, status);
        if (Array.isArray(res?.warnings) && res.warnings.length) setError(res.warnings.join(" "));
      })
      .catch((err) => {
        setActioning(null);
        if (err?.status === 409 || err?.status === 400) {
          load(mode, status);
          setError(err.message || "This card changed since it loaded — review it and try again.");
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Accept failed — try again.");
      });
  };
  const attachContact = (item, customerId, role) => familyCardAction(item, "attach-contact", { customer_id: customerId, role }, "Attach failed — try again.");
  const newCustomerFromCard = (item) => familyCardAction(item, "new-customer", {}, "New customer failed — try again.");

  const openDeny = (item, kind) => { setDenyFields([]); setDenyFor({ item, kind }); };
  const toggleDenyField = (key) =>
    setDenyFields((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));

  const setEmailConfirmDraft = (itemId, patch) =>
    setEmailConfirmDrafts((prev) => ({
      ...prev,
      [itemId]: { selected: null, typed: "", ...(prev[itemId] || {}), ...patch },
    }));

  // Confirm one of the card's candidates (or a typed address) — the one
  // in-band way to satisfy the server's EMAIL_DISAGREEMENT_UNCONFIRMED
  // guard: it retargets the hold, corrects the customer/lead record where
  // one exists, and resolves the card in the same request.
  const confirmEmail = (item, email) => {
    setActioning(item.id);
    adminFetch(`/admin/triage/${item.id}/confirm-email`, {
      method: "POST",
      body: JSON.stringify({ email, expected_updated_at: item.updated_at || null }),
    })
      .then(() => {
        setActioning(null);
        setEmailConfirmDrafts((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        load(mode, status, autoOnly);
      })
      .catch((err) => {
        setActioning(null);
        // Only a stale card version reloads (same split as recordVerdict):
        // every other 409 (LEAD_NOT_RESOLVED, EMAIL_IN_USE, CALL_RELINKED…)
        // carries the server's own instruction, which a reload would bury.
        if (err?.status === 409 && err?.code === "STALE_CARD_VERSION") {
          load(mode, status, autoOnly);
          setError("This card changed since it loaded — review the refreshed evidence before confirming.");
          return;
        }
        if (err?.status === 409 && err?.message) {
          setError(err.message);
          return;
        }
        if (err?.status === 400 && err?.message) {
          setError(err.message);
          return;
        }
        setError(isRateLimitError(err) ? "You're going too fast — try again in a few seconds." : "Confirm failed — try again.");
      });
  };

  const isTriage = mode === "triage";
  const isOpenView = isTriage && (status === "open" || status === "in_progress");

  return (
    <div className="flex flex-col gap-4 px-3 md:px-0 pb-10">
      <div className="u-scroll-strip -m-1 flex gap-2 p-1 pt-4 [&>*]:shrink-0 [&>*]:whitespace-nowrap" role="group" aria-label="Triage views">
        <Button density="comfortable" aria-pressed={isTriage} onClick={() => setMode("triage")}>Needs review</Button>
        <Button density="comfortable" aria-pressed={!isTriage} onClick={() => setMode("auto_routed")}>Auto-routed</Button>
      </div>

      {isTriage && (
        <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap" role="group" aria-label="Triage status">
          {STATUS_TABS.map((t) => (
            <Button key={t.key} density="comfortable" aria-pressed={status === t.key} onClick={() => setStatus(t.key)}>
              {t.label}<span className="font-mono u-nums">{counts[t.key] ?? 0}</span>
            </Button>
          ))}
          <HeldLinesChip held={held} isAdmin={isAdmin} />
          {(status === "resolved" || status === "dismissed") && (
            <Button density="comfortable" aria-pressed={autoOnly} onClick={() => setAutoOnly((v) => !v)}>Auto-closed only</Button>
          )}
        </div>
      )}

      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {loadError && <ActionFeedback error onRetry={() => load(mode, status, autoOnly)}>{loadError}</ActionFeedback>}

      <HeldLinesPanel held={held} isAdmin={isAdmin} triageMode={isTriage} actioning={actioning} onRelease={setLineCanTextFor} />

      <Card>
        <CardBody>
          {loading ? (
            <div className="p-8 text-center text-ink-tertiary text-14">Loading…</div>
          ) : loadError ? (
            <div className="p-10 text-center">
              <div className="text-14 text-ink-secondary">Could not load this list.</div>
            </div>
          ) : items.length === 0 ? (
            <div className="p-10 text-center">
              <div className="text-14 text-ink-secondary">
                {isTriage ? (status === "open" ? "No calls awaiting review." : "Nothing here.") : "No auto-routed calls yet."}
              </div>
            </div>
          ) : (
            <div className="divide-y divide-zinc-200">
              {items.map((item) => {
                const synopsis = cardSynopsis(item);
                const recId = item.recording_sid || item.call_log_id;
                const busyKey = isTriage ? item.id : item.call_log_id;
                // Bounce follow-up cards aren't call verdicts — the server
                // rejects accept/deny on them; they resolve individually.
                const isBounceCard = isTriage && item.reason_code === "email_bounce_reverify";
                // Property-role cards apply their parked proposals with one
                // click instead of an accept/deny verdict (the server rejects
                // verdicts on them, same as bounce cards).
                const isPropertyRoleCard = isTriage && item.reason_code === "property_role_confirm";
                const isCallPropertyRoleCard = isPropertyRoleCard && !isSmsPropertyRoleItem(item);
                // Parked reschedule-link promises aren't call verdicts either —
                // the server 400s /verdict on them (settling the underlying
                // commitment needs the single-card Resolve/Dismiss transition,
                // same as bounce and property-role cards above).
                const isPromiseCard = isTriage && item.reason_code === "reschedule_link_promise";
                // An owed follow-up visit (the primary booked; visit 2 is
                // booked by hand) — settled by its own Resolve once booked,
                // never by a call verdict (the server 400s /verdict on it).
                // Both are settled by their own Resolve (never a call verdict; the server 400s /verdict).
                // A no-text line's Resolve keeps the calling line blocked for texts; Dismiss releases it.
                const isFollowUpCard = isTriage && Object.hasOwn(RESOLVE_ONLY_LABELS, item.reason_code);
                // Accepting a house-number conflict stores a calibration
                // `deny · address` on route_feedback; neither the settled
                // conflict nor the recovery task it files is judged by it.
                // A missing first name is an owed capture, not a call verdict (the server
                // 400s /verdict on it): enter the name on the customer record, then Resolve
                // (or Dismiss). The sweep also closes it once the record carries a name.
                const isAdminResolveCard = isTriage && ADMIN_RESOLVE_REASONS.has(item.reason_code);
                // The cards above (and the conflict / recovery tasks) are not call verdicts: no verdict badge.
                const isNoVerdictCard = isTriage && NO_VERDICT_REASONS.has(item.reason_code);
                const isVisitProposal = isTriage && ["reschedule_proposal", "cancel_proposal"].some((kind) => parsePayload(item.payload)?.[kind]);
                // A street-level address hold settles with its visit (confirm,
                // correct or cancel it) — the server 409s Accept / Deny / Dismiss
                // on it while the visit is unconfirmed, so no verdict buttons. Dismiss
                // stays: it is refused with the instruction while the visit is
                // unconfirmed and closes the card once the visit was cancelled.
                const isStreetLevelHoldCard = isTriage && item.reason_code === "outbound_booking_review" && !!parsePayload(item.payload)?.street_level_address;
                // V1/V2 email disagreement — Accept/Deny 400/409 on this
                // card until the confirm-email form below satisfies it.
                const isEmailDisagreementCard = isTriage && !!parsePayload(item.payload)?.email_disagreement;
                const isEmailTypedConfirmCard = isTriage && item.email_typed_confirm === true;
                // While the re-transcription is still running the card is a
                // placeholder — resolving it would bury the candidates the
                // worker is about to write (the worker reopens a card closed
                // mid-analysis, but don't invite it).
                const isAnalyzing = isBounceCard && !!parsePayload(item.payload)?.analyzing;
                return (
                  <div
                    key={isTriage ? item.id : item.route_decision_id}
                    className={cn(
                      "py-4 first:pt-0 last:pb-0 pl-3 border-l-[3px]",
                      isOpenView && item.severity === "blocking"
                        ? "border-l-alert-fg bg-alert-bg/30"
                        : "border-l-transparent"
                    )}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-14 font-medium text-zinc-900 truncate">{callerName(item)}</span>
                          {isTriage ? (
                            <Badge tone={item.severity === "blocking" ? "alert" : "neutral"}>
                              {reasonLabel(item.reason_code)}
                            </Badge>
                          ) : (
                            <Badge tone="neutral">Auto-routed{item.sms_enqueued ? " · SMS sent" : ""}</Badge>
                          )}
                          {isTriage && item.resolution_source === "auto" && (
                            <Badge tone="neutral">Auto-closed</Badge>
                          )}
                          {/* route_feedback joins by call_log_id, so a verdict
                              on the call's ROUTING card would render here as if
                              it judged this still-pending property card — the
                              two resolve independently. */}
                          {!isNoVerdictCard && !isVisitProposal && !isStreetLevelHoldCard && (
                            <VerdictBadge verdict={item.feedback_verdict} wrongFields={item.feedback_wrong_fields} />
                          )}
                        </div>
                        <div className="text-14 text-ink-tertiary mt-0.5">
                          {(item.customer_phone || item.from_phone || "")}{" · "}
                          {timeAgo(item.call_created_at || item.created_at)}
                        </div>
                      </div>

                      {/* Actions: open triage items, or ANY auto-routed call.
                          Auto-routed rows keep both buttons even after a verdict
                          so an accidental deny (or a changed mind) can be flipped
                          back to accept — the verdict badge shows current state. */}
                      {(isOpenView || !isTriage) && (
                        <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap sm:shrink-0">
                          {isOpenView && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={actioning === busyKey}
                              onClick={() => isVisitProposal ? dismissRescheduleProposal(item) : setDismissFor(item)}
                            >
                              Dismiss
                            </Button>
                          )}
                          {isVisitProposal ? <Link to="/admin/communications#tab=owed" className={buttonStyles({ density: "comfortable", className: "no-underline" })}>Review in Promises</Link> : isStreetLevelHoldCard ? (
                            isAdmin ? (
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={actioning === busyKey}
                                onClick={() => { setHoldReadBack(false); setConfirmHoldFor(item); }}
                              >
                                Confirm address &amp; book
                              </Button>
                            ) : null
                          ) : isPropertyRoleCard ? (
                            isCallPropertyRoleCard && (
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={actioning === busyKey}
                                onClick={() => applyPropertyRoles(item)}
                              >
                                {actioning === busyKey ? "Applying…" : "Apply roles"}
                              </Button>
                            )
                          ) : isBounceCard ? (
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={actioning === busyKey || isAnalyzing}
                              onClick={() => resolveItem(item)}
                            >
                              {isAnalyzing ? "Analyzing…" : actioning === busyKey ? "Saving…" : "Resolve"}
                            </Button>
                          ) : isPromiseCard ? (
                            // Two ways to settle a parked promise: it was
                            // handled some other way (Mark handled → /resolve,
                            // settles the commitment as fulfilled), or the
                            // obligation no longer applies (the generic
                            // Dismiss button above → void). Neither is a call
                            // verdict, so neither posts to /verdict.
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={actioning === busyKey}
                              onClick={() => resolveItem(item)}
                            >
                              {actioning === busyKey ? "Saving…" : "Done"}
                            </Button>
                          ) : isAdminResolveCard ? (
                            // Admin-only (the server hides the family card from techs and 403s a non-admin
                            // Resolve): the first name is entered on the customer record, which only an
                            // admin edits, and the family card is the office's link.
                            isAdmin ? (
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={actioning === busyKey}
                                onClick={() => resolveItem(item)}
                              >
                                {actioning === busyKey ? "Saving…" : "Resolve"}
                              </Button>
                            ) : null
                          ) : isFollowUpCard ? (
                            <ResolveOnlyActions
                              item={item}
                              busy={actioning === busyKey}
                              onResolve={() => resolveItem(item)}
                              onLineCanText={() => setLineCanTextFor(item)}
                            />
                          ) : (
                            <>
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={actioning === busyKey}
                                onClick={() => openDeny(item, isTriage ? "triage" : "auto_routed")}
                              >
                                Deny
                              </Button>
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={actioning === busyKey}
                                onClick={() => recordVerdict(item, isTriage ? "triage" : "auto_routed", "accept")}
                              >
                                Accept
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <p className="text-14 text-ink-secondary mt-2 whitespace-pre-wrap line-clamp-6">{synopsis}</p>

                    {isTriage && React.createElement(EVIDENCE_BY_REASON[item.reason_code] || ConfirmEvidence, { payload: item.payload, reasonCode: item.reason_code, openCustomerIds: item.owed_customer_open_ids, livePhone: item.customer_phone, isOpenView, isAdmin, canSave: item.can_save_contact_note === true, canAttach: item.can_attach_contact === true, canNewCustomer: item.can_new_customer === true, busy: actioning === busyKey, onSave: () => saveContactNote(item), onAttach: (customerId, role) => attachContact(item, customerId, role), onNewCustomer: () => newCustomerFromCard(item), onChanged: () => load(mode, status), callPrepay: item.call_prepay || null, onAcceptPrepay: () => acceptCallPrepay(item), tapFor: item, onAcceptPhoneYes: (token) => acceptCallPhoneYes(item, token) })}
                    {isTriage && <ClosedNoTextAction item={item} onLineCanText={() => setLineCanTextFor(item)} />}
                    {isPropertyRoleCard && (
                      <PropertyRoleEvidence
                        item={item}
                        payload={item.payload}
                        draft={smsPropertyDrafts[`${item.id}:${item.updated_at || ""}`]}
                        isOpenView={isOpenView}
                        isAdmin={isAdmin}
                        busy={actioning === busyKey}
                        onChange={(nextDraft) => setSmsPropertyDrafts((prev) => ({
                          ...prev,
                          [`${item.id}:${item.updated_at || ""}`]: nextDraft,
                        }))}
                        onApply={(extra) => applyPropertyRoles(item, extra)}
                      />
                    )}
                    {isEmailDisagreementCard && isOpenView && !isAdmin && (
                      <div className="mt-2 text-14 text-ink-tertiary">
                        Confirming the email spelling needs an admin.
                      </div>
                    )}
                    {(isEmailDisagreementCard || isEmailTypedConfirmCard) && isOpenView && isAdmin && (
                      <EmailConfirmForm
                        itemId={item.id}
                        payload={item.payload}
                        typedConfirm={isEmailTypedConfirmCard}
                        draft={emailConfirmDrafts[item.id]}
                        busy={actioning === item.id}
                        onChange={(patch) => setEmailConfirmDraft(item.id, patch)}
                        onConfirm={(email) => confirmEmail(item, email)}
                      />
                    )}

                    {isStreetLevelHoldCard && isOpenView && !isAdmin && (
                      <div className="mt-2 text-14 text-ink-tertiary">
                        Confirming the address needs an admin.
                      </div>
                    )}

                    {item.resolution_note && (
                      <div className="text-14 text-ink-tertiary mt-2 italic">Note: {item.resolution_note}</div>
                    )}

                    {item.recording_available && recId && (
                      <div className="mt-2 bg-zinc-50 border-hairline border-zinc-200 rounded-md p-2">
                        <div className="mb-1 text-14 font-medium text-ink-tertiary">Recording</div>
                        <AuthenticatedCallAudio
                          recordingId={recId}
                          className="w-full"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Deny → "what was wrong?" field picker */}
      <Dialog open={!!denyFor} onClose={() => setDenyFor(null)} size="sm">
        {denyFor && (
          <>
            <DialogHeader>
              <DialogTitle>What was wrong?</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="mb-3 text-14 font-medium text-zinc-900">{callerName(denyFor.item)}</p>
              <div className="mb-3 grid grid-cols-2 gap-2" role="group" aria-label="Wrong parts">
                {WRONG_FIELD_OPTIONS.map((o) => (
                  <Button key={o.key} className="last:odd:col-span-2" aria-pressed={denyFields.includes(o.key)} onClick={() => toggleDenyField(o.key)}>
                    {o.label}
                  </Button>
                ))}
              </div>
              <Textarea id="deny-note" aria-label="Note" rows={2} placeholder="Note (optional)…" defaultValue="" />
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" size="sm" onClick={() => setDenyFor(null)}>Cancel</Button>
              <Button
                variant="primary"
                size="sm"
                disabled={actioning === (denyFor.kind === "triage" ? denyFor.item.id : denyFor.item.call_log_id)}
                onClick={() => {
                  const note = document.getElementById("deny-note")?.value?.trim() || null;
                  recordVerdict(denyFor.item, denyFor.kind, "deny", denyFields, note);
                }}
              >
                Submit deny
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>

      {/* Street-level address hold: read the address back, then confirm the visit */}
      <LineCanTextDialog
        item={lineCanTextFor}
        actioning={actioning}
        onClose={() => setLineCanTextFor(null)}
        onConfirm={(item) => { setLineCanTextFor(null); lineCanGetTexts(item); }}
      />

      <HoldConfirmDialog
        item={confirmHoldFor}
        readBack={holdReadBack}
        onReadBackChange={setHoldReadBack}
        actioning={actioning}
        onClose={closeHoldDialog}
        onConfirm={confirmHold}
      />

      {/* Dismiss (triage only) — not actionable, no verdict */}
      <Dialog open={!!dismissFor} onClose={() => setDismissFor(null)} size="sm">
        {dismissFor && (
          <>
            <DialogHeader>
              <DialogTitle>Dismiss this card?</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="mb-2 text-14 font-medium text-zinc-900">{callerName(dismissFor)}</p>
              <Textarea id="dismiss-note" aria-label="Note" rows={3} placeholder="Note (optional)…" defaultValue="" />
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" size="sm" onClick={() => setDismissFor(null)}>Cancel</Button>
              <Button
                variant="primary"
                size="sm"
                disabled={actioning === dismissFor.id}
                onClick={() => {
                  const note = document.getElementById("dismiss-note")?.value?.trim() || null;
                  dismissItem(dismissFor, note);
                }}
              >
                {actioning === dismissFor.id ? "Saving…" : "Dismiss"}
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>
    </div>
  );
}
