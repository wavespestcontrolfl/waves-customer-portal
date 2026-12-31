const express = require('express');
const router = express.Router();
const Joi = require('joi');
const db = require('../models/db');
const { authenticate } = require('../middleware/auth');
const logger = require('../services/logger');
const NotificationService = require('../services/notification-service');
const nestAddon = require('../services/nest-addon');
const { normalizeServiceType } = require('../utils/service-normalizer');
const { qualifyingKeysForRow } = require('../services/waveguard-existing-services');
const { normalizePropertyType } = require('../services/pricing-engine/commercial-helpers');
const { isCommercialServiceRow } = require('../services/self-booking-plan-sync');

function isCommercialScheduledVisit(row = {}, scope = null, customer = null) {
  const propType = row.property_property_type
    || row.property_occupancy_type
    || scope?.property?.property_type
    || scope?.property?.occupancy_type
    || customer?.property_type;
  if (normalizePropertyType(propType) === 'commercial') return true;
  return isCommercialServiceRow({
    service_type: row.service_type,
    service_key: row.catalog_service_key,
    service_name: row.catalog_service_name,
  });
}

// Portal coverage flag for one upcoming row — the SAME guard chain the tier
// evidence loaders run (codex #3591 r39 P2): a commercial row or a NON-bait
// rodent-led row (trapping/exclusion — catalog identity first, label only for
// unlinked rows) is never plan coverage, even when its stale/canonical
// service_type ("Rodent Pest Control") would classify as pest_control on the
// combined text. Only then does the family classifier decide.
// Every plan family the row covers (a combined visit, "Lawn + Tree & Shrub
// Service", covers more than one). The row's serviceFamily is the first.
function portalRowWaveGuardFamilies(row) {
  const { isCommercialServiceRow, isNonBaitRodentServiceRow } = require('../services/self-booking-plan-sync');
  if (isCommercialServiceRow(row) || isNonBaitRodentServiceRow(row)) return [];
  return qualifyingKeysForRow(row);
}
function portalRowWaveGuardFamily(row) {
  const keys = portalRowWaveGuardFamilies(row);
  return keys.length > 0 ? keys[0] : null;
}
function portalRowQualifiesForWaveGuard(row) {
  return portalRowWaveGuardFamily(row) !== null;
}
// The service families of the customer's plan, for the two portal places
// that NAME them (Billing's Plan Charges, the Learn sentence). Two existing
// server rules decide, and the portal client rebuilds neither from labels:
//   - which visits count: the tier alignment's row rule
//     (serviceRowCountsTowardWaveGuard: recurring, live, not a re-service,
//     not booked through a one-time source);
//   - which families a visit covers: the verdict this answer already gives
//     each visit (portalRowWaveGuardFamilies: the catalog identity before
//     the label; no commercial, non-bait rodent or misting row). So the
//     list and a visit's own waveguardQualifying never disagree.
// `rows` are the list query's rows: a booking the office has not reviewed
// (customerVisibleBookingWhere) names nothing, and the catalog identity is
// that query's own join, with no second read to fail or fall back.
function portalPlanFamilies(rows) {
  const { serviceRowCountsTowardWaveGuard } = require('../services/self-booking-plan-sync');
  const families = new Set();
  for (const s of rows) {
    if (!serviceRowCountsTowardWaveGuard(s)) continue;
    portalRowWaveGuardFamilies({
      service_type: s.service_type,
      service_key: s.catalog_service_key,
      service_name: s.catalog_service_name,
      catalog_billing_type: s.catalog_billing_type,
    }).forEach((family) => families.add(family));
  }
  return [...families];
}
// The customer's visit list holds these statuses. A visit the technician has
// started (en_route, on_site) is not on the list, but it is still plan
// evidence until it completes: the plan-coverage read loads it for
// portalPlanFamilies only.
const VISIT_LIST_STATUSES = ['pending', 'confirmed', 'rescheduled'];
const VISIT_IN_PROGRESS_STATUSES = ['en_route', 'on_site'];
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyStamp } = require('../services/service-report/time-format');
const { calendarIcsAvailable, arrivalWindowEndsAt, UPCOMING_STATUSES, groupedIcsVerdict } = require('../services/appointment-ics-eligibility');
const { dayOnlyIds, dayOnlyFields, shownSlotFor } = require('../services/time-display');
const { toldStarts } = require('../services/scheduling/told-window');

// Add-to-calendar link for a visit row, or null. The eligibility verdict is
// NOT re-derived here — services/appointment-ics-eligibility.js owns it and
// routes/appointment-public.js's .ics route applies the same predicate, so the
// portal can never advertise a link that 404s or hide one the route serves
// (codex r3 P1).
const {
  OFFICE_REVIEW_PENDING_SOURCE_ACTIONS, isUnreviewedDispatchOwned, customerVisibleBookingWhere,
} = require('../services/call-booking-source-actions');
const { awaitingCustomerPick, AWAITING_PICK_REFUSAL } = require('../services/scheduling/self-serve-notice');
const { hasCancellableWork } = require('../services/cancellation-eligibility');
// Contact session (GATE_CONTACT_LOGIN): a contact is view-only, so its
// schedule payloads carry no action bearer (reschedule / calendar tokens,
// the re-service page, the overlay handoff).
const {
  projectSchedulePayload,
  projectNextPayload,
  sessionRecordScope,
} = require('../services/contact-session-projection');
const {
  accountPropertyIds,
  accountSavedProperties,
  appPropertyScopeEnabled,
  applyPropertyPredicate,
  assignVisitsToEntries,
  isSecondarySelection,
  resolveSessionScope,
  resolvedScopePayload,
} = require('../services/account-properties');
// Visit prep photos (customer-visit-photos-scope-20260928.md PR 4, "app
// entry"): GATE_VISIT_PREP_PHOTOS. `visitPrep` owns eligibility/storage;
// `appointment-public.js` (required lazily below, never at module top — it
// requires visit-prep.js itself, so a top-level require here would still be
// fine, but every OTHER cross-route reuse in this file already requires
// lazily inline, e.g. `./reschedule-public` above) is the public token
// route's own module and is reused here for its exported
// deriveVisitPrepEligibility / reloadEligibleVisitPrepRowCore / visitPrepUpload
// / notifyOfficeVisitPrepSubmission / dispatchOwnedUnreviewed — never a
// second copy of any of them.
const { visitPrepPhotosLive } = require('../config/feature-gates');
// Lazy: visit-prep.js loads routes/requests.js at require time, which this
// router must not pull in for every caller (and its tests' auth mocks).
const visitPrepService = () => require('../services/visit-prep');

router.use(authenticate);

const listQuerySchema = Joi.object({
  days: Joi.number().integer().min(1).max(365).default(90),
  // allProperties=1 (GATE_APP_PROPERTY_SCOPE): the CUSTOMER's whole schedule
  // as a NARROW coverage projection — service identity and dates only, no
  // windows, technician, confirm state or reschedule/calendar bearer links.
  // WaveGuard coverage is per customer (owner ruling 2026-06-29), so the My
  // Plan tab's coverage evidence must see the services at every house, but
  // a session scoped to one house must never recover the other houses'
  // actionable links through this client-controlled flag (codex #4207).
  allProperties: Joi.boolean().truthy('1').falsy('0').default(false),
});

function calendarUrlFor(row, now = new Date()) {
  if (process.env.GATE_APPOINTMENT_PAGE !== 'true') return null;
  if (!row?.reschedule_token) return null;
  if (!calendarIcsAvailable(row, now)) return null;
  return `/api/public/appointment/${row.reschedule_token}/calendar.ics`;
}

// The grouped calendar verdict is NOT derived here (codex #3609 uncapped
// audit P1): services/appointment-ics-eligibility.groupedIcsVerdict is the
// one definition shared with the public ICS route, so the portal never
// advertises a link that route rejects. This wrapper only loads the live
// members and fails closed on an unreadable membership.
async function groupedCalendarVerdict(visitId) {
  try {
    const members = await require('../services/visit-groups').openMembers(db, visitId);
    // Fewer than two live members is NOT a grouped stop for calendar
    // purposes (codex #3609 r34): groupedVisit() answers true for a FROZEN
    // singleton too (that verdict blocks rescheduling), but the public ICS
    // route serves that row's own file — so the link must come from the
    // row path (null), never a blocked grouped verdict that hides it.
    if (!Array.isArray(members) || members.length < 2) return null;
    return groupedIcsVerdict(members);
  } catch {
    return { blocked: true, endsAt: null };
  }
}

// Grouped rows: same gate/token posture as calendarUrlFor, but eligibility
// and expiry come from the STOP's verdict, never the row's own window.
function groupedCalendarUrl(row, verdict, now = new Date()) {
  if (process.env.GATE_APPOINTMENT_PAGE !== 'true') return null;
  if (!row?.reschedule_token) return null;
  if (!UPCOMING_STATUSES.has(String(row.status || '').toLowerCase())) return null;
  if (verdict.blocked || !verdict.endsAt || verdict.endsAt < now) return null;
  return `/api/public/appointment/${row.reschedule_token}/calendar.ics`;
}

// The instant the link stops being servable, straight from the same owner, so
// the client never reconstructs the deadline (no second date parser, no
// duplicated window constant — codex r6 P1).
function calendarExpiresAtFor(row, now = new Date()) {
  if (!calendarUrlFor(row, now)) return null;
  const endsAt = arrivalWindowEndsAt(row);
  return endsAt ? endsAt.toISOString() : null;
}


// Quick Move "let the customer pick a day": a visit handed to the customer
// (customer_pick_by set) with no window yet is waiting on the customer's pick, and
// its date is a placeholder. The instant the pick stays open until, as an ISO
// string; null for every other visit, so the portal renders those as before.
function customerPickByIso(row) {
  if (!row || !row.customer_pick_by || row.window_start) return null;
  const at = new Date(row.customer_pick_by);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

// GATE_DAY_ONLY_PROMISE (part C1): a visit the customer was told only the DAY for shows no hour. `hidden` is the
// Set of row ids from ONE dayOnlyIds() call per payload. The server blanks the hour fields (an older app bundle then
// renders the date alone) and adds day_only + arrival_note. Not in the set (hour told, inside the 24-hour
// cutoff, any lookup failure): the fields are exactly today's, and no key is added.
const hourOf = (hidden, row, field) => (hidden.has(String(row.id)) ? null : row[field]);

// The calendar link's expiry carries the arrival window's end (an hour). A day-only visit gets the end of its ET day,
// so the link stays offered and no hour rides the payload.
function calendarExpiryFor(hidden, row, expiresAt) {
  if (!expiresAt || !hidden.has(String(row.id))) return expiresAt;
  const endOfDay = parseETDateTime(`${dateOnlyStamp(row.scheduled_date)}T23:59`);
  return endOfDay && !Number.isNaN(endOfDay.getTime()) ? endOfDay.toISOString() : null;
}

/** The hour fields and day-only fields of one visit entry, spread into the entry (nothing is added for a shown hour). */
/** `told` = toldStarts() of the payload's rows: a visit moved later after its customer was told keeps the told start. */
function timeFieldsFor(hidden, row, told) {
  const known = told.has(String(row.id)) ? { ...row, window_start: `${told.get(String(row.id))}:00` } : row;
  return {
    windowStart: hourOf(hidden, known, 'window_start'),
    windowEnd: hourOf(hidden, row, 'window_end'),
  };
}

// =========================================================================
// GET /api/schedule — Upcoming scheduled services
// =========================================================================
router.get('/', async (req, res, next) => {
  try {
    const { value, error } = listQuerySchema.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const { days } = value;
    // A CONTACT session (GATE_CONTACT_LOGIN) never takes the allProperties
    // escape hatch: that plan-coverage payload returns before the contact
    // projection below and carries the holder's plan and cancellable-work
    // facts (codex #6363 r14 P2). The flag reads as unset for a contact.
    const allProperties = value.allProperties && !req.contactSession;
    // ET calendar day, matching the etDateString() lower bound below — a UTC
    // cutoff rolls the window an ET-evening early (scheduled_date is a DATE).
    const cutoffDate = etDateString(addETDays(new Date(), days));

    // Saved-property scope (GATE_APP_PROPERTY_SCOPE): the session's selected
    // property, or the primary. No predicate at all for gate-off and
    // single-home customers (services/account-properties.js) — nor for a
    // plan-coverage read (allProperties), which must see every house. A
    // contact's scope is the holder's primary property whatever the gate
    // (codex #6363 r16 security P1).
    const scope = allProperties ? null : await sessionRecordScope(req);
    const upcomingQuery = db('scheduled_services')
      .where({ 'scheduled_services.customer_id': req.customerId });
    applyPropertyPredicate(upcomingQuery, scope);
    // GATE_VISIT_HOLD: a held visit is not an upcoming appointment. The plan-coverage read (allProperties) keeps it: it is
    // still a plan visit, and hiding it would make the plan look short.
    require('../services/visit-hold').excludeHeld(upcomingQuery, 'scheduled_services', !allProperties);
    const listRows = await upcomingQuery
      .whereIn('scheduled_services.status', allProperties ? [...VISIT_LIST_STATUSES, ...VISIT_IN_PROGRESS_STATUSES] : VISIT_LIST_STATUSES)
      // A call-created follow-up (visit 2) is dispatch-owned until the office
      // confirms the exact time — hide the still-pending, never-confirmed row
      // so the portal can't surface (and confirm) the default interval before
      // dispatch reviews it. De Morgan with NULL-safe legs: most rows have no
      // source_action, and `NOT (NULL = x)` would filter them out.
      .where(customerVisibleBookingWhere)
      .where('scheduled_services.scheduled_date', '>=', etDateString())
      .where('scheduled_services.scheduled_date', '<=', cutoffDate)
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      // Catalog identity for the qualification flag below (codex #3591 r23
      // P1): a stale service_type label ("Rodent Trapping" on a row
      // repointed to rodent_bait_quarterly) must not decide coverage.
      .leftJoin('services as catalog_svc', 'scheduled_services.service_id', 'catalog_svc.id')
      .leftJoin('customer_properties as prop', 'scheduled_services.property_id', 'prop.id')
      .select(
        'scheduled_services.*',
        'technicians.name as technician_name',
        'catalog_svc.service_key as catalog_service_key',
        'catalog_svc.name as catalog_service_name',
        'catalog_svc.billing_type as catalog_billing_type',
        'prop.property_type as property_property_type',
        'prop.occupancy_type as property_occupancy_type'
      )
      .orderBy('scheduled_services.scheduled_date', 'asc');
    // The visit list itself is unchanged: in-progress rows (loaded for the
    // plan-coverage read's planFamilies only) never enter it.
    const upcoming = allProperties ? listRows.filter((s) => VISIT_LIST_STATUSES.includes(s.status)) : listRows;

    // The SAME cancellation-eligibility verdict POST /api/requests enforces,
    // so the Plan tab's Account Options gate renders from the server's
    // answer instead of approximating it from the visit list above — which
    // deliberately omits rows the guard still counts (date-exempt
    // 'rescheduled' rebook intents, dispatch-owned pending follow-ups) and
    // says nothing about billing.
    const cancellable = await hasCancellableWork(req.customerId);
    // GATE_DAY_ONLY_PROMISE (part C1): ONE bulk read for this payload (both branches below).
    const [hidden, told] = await Promise.all([dayOnlyIds(db, upcoming), toldStarts(db, upcoming)]);

    if (allProperties) {
      // Coverage projection only (see listQuerySchema): nothing actionable —
      // returned BEFORE the re-service tie-in and the per-row grouped-visit /
      // calendar verdicts below, which cost one or two queries per visit and
      // feed only the actionable payload (GitHub codex r10 P2).
      return res.json({
        coverageOnly: true,
        hasCancellableWork: cancellable,
        reservice: null,
        overlayHandoff: false,
        // The plan's service families. In this projection only: the
        // house-scoped list holds one house's visits, and a contact session
        // never takes this branch.
        planFamilies: portalPlanFamilies(listRows),
        upcoming: upcoming.map((s) => ({
          id: s.id,
          date: s.scheduled_date,
          // Arrival windows stay: the Year-at-a-glance calendar prints them
          // (a time of day is not a cross-house action). Day-only visits show the day alone.
          ...timeFieldsFor(hidden, s, told),
          serviceType: normalizeServiceType(s.service_type),
          status: s.status,
          isRecurring: s.is_recurring === true,
          isCallback: s.is_callback === true,
          waveguardQualifying: portalRowQualifiesForWaveGuard({
            service_type: s.service_type,
            service_key: s.catalog_service_key,
            service_name: s.catalog_service_name,
            catalog_billing_type: s.catalog_billing_type,
          }),
          serviceFamily: portalRowWaveGuardFamily({
            service_type: s.service_type,
            service_key: s.catalog_service_key,
            service_name: s.catalog_service_name,
            catalog_billing_type: s.catalog_billing_type,
          }),
          serviceDisplayName: (() => {
            if (!s.catalog_service_name) return null;
            const withCatalog = portalRowWaveGuardFamily({
              service_type: s.service_type,
              service_key: s.catalog_service_key,
              service_name: s.catalog_service_name,
              catalog_billing_type: s.catalog_billing_type,
            });
            const labelOnly = portalRowWaveGuardFamily({ service_type: s.service_type });
            return withCatalog && withCatalog !== labelOnly ? normalizeServiceType(s.catalog_service_name) : null;
          })(),
          ...dayOnlyFields(hidden.has(String(s.id))),
        })),
      });
    }

    // Self-serve re-service tie-in (GATE_RESERVICE_SELF_SERVE): when the
    // customer's LIVE plan state grants a lane, the portal offers the same
    // standing /reservice/:token page the office texts (services/
    // reservice-scheduler.js owns eligibility). Same-customer token, so
    // exposing it here adds no reach beyond the customer's own texts — the
    // exact posture rescheduleUrl below takes. Null while the gate is dark,
    // the customer has no lane, or the row predates the token backfill —
    // the portal simply doesn't render the CTA. Best-effort: a lookup
    // failure must not break the schedule list.
    let reservice = null;
    // The self-serve re-service page books at the customer's PRIMARY address,
    // so under a secondary saved-property selection the handoff is withheld
    // (codex #4207 r1g P1): offering it would book house A from house B's
    // screen. The overlay then files a notify-only ticket as before the
    // streamline; a property-carrying re-service link is a follow-up.
    const secondarySelection = isSecondarySelection(scope);
    try {
      const { reserviceSelfServeEnabled, reserviceLanesForCustomer } = require('../services/reservice-scheduler');
      if (!secondarySelection && reserviceSelfServeEnabled()) {
        const customer = await db('customers')
          .where({ id: req.customerId })
          .whereNull('deleted_at')
          .first('id', 'active', 'waveguard_tier', 'monthly_rate', 'reservice_token');
        const lanes = (customer && customer.active !== false && customer.reservice_token)
          ? await reserviceLanesForCustomer(customer)
          : [];
        if (lanes.length) {
          reservice = { url: `/reservice/${customer.reservice_token}`, lanes };
        }
      }
    } catch (err) {
      logger.warn(`[schedule] reservice tie-in lookup failed for ${req.customerId}: ${err.message}`);
    }

    // Calendar links remain group-aware for legacy visit_id rows (local audit r32):
    // the ICS route 404s a grouped stop whose membership cannot be read, that has
    // a member awaiting rebook, or that is underway — a row-only calendarUrlFor
    // would hand out a link that deterministically 404s.
    const calendarVerdictById = new Map();
    for (const s of upcoming) {
      if (!s.visit_id) continue;
      calendarVerdictById.set(String(s.id), await groupedCalendarVerdict(s.visit_id));
    }


    const payload = {
      // The selection this read was actually scoped to (GATE_APP_PROPERTY_SCOPE):
      // the client compares it with what it shows and re-reads the property
      // list on a mismatch (a house retired mid-session, a gate flip) instead
      // of acting on these visits under another house's label.
      propertyScope: resolvedScopePayload(scope),
      hasCancellableWork: cancellable,
      reservice,
      // Streamline (owner ruling 2026-08-08): when true, the Request Service
      // overlay hands an eligible pest/lawn issue straight to the picker
      // (reservice.url above) instead of filing a notify-only
      // service_requests ticket, and schedule_change offers the per-visit
      // /reschedule token pages below. Top-level — the reschedule half
      // applies even when no re-service lane is granted. COMPOSITE
      // fail-closed predicate: the streamline rides on top of the self-serve
      // surface, so killing EITHER gate goes fully dark (feature-gates
      // contract). The client keys ONLY off this server-computed flag, so
      // the overlay stays byte-identical until Adam flips the gate.
      overlayHandoff: require('../config/feature-gates').isEnabled('reserviceStreamline')
        && require('../services/reservice-scheduler').reserviceSelfServeEnabled(),
      upcoming: upcoming.map(s => ({
        id: s.id,
        date: s.scheduled_date,
        ...timeFieldsFor(hidden, s, told),
        // Set only while the visit waits for the customer's pick (see above).
        customerPickBy: customerPickByIso(s),
        serviceType: normalizeServiceType(s.service_type),
        status: s.status,
        technician: s.technician_name,
        isCommercial: isCommercialScheduledVisit(s, scope, req.customer),
        customerConfirmed: s.customer_confirmed,
        confirmedAt: s.confirmed_at,
        // scheduled_services.notes is staff/automation scratch (migration
        // bookkeeping, internal pricing, scheduler stamps) — hidden from the
        // customer payload by owner directive 2026-07-19. Nothing in the
        // portal client rendered it; it only rode the JSON.
        // Plan-coverage signals so the portal can distinguish recurring WaveGuard
        // visits from one-time visits and free re-service callbacks.
        isRecurring: s.is_recurring === true,
        isCallback: s.is_callback === true,
        // Server-derived WaveGuard qualification for this row's family
        // (the same classifier alignment uses, which follows the LIVE
        // rodent_waveguard.tier_qualifier flag) — the portal reads this
        // instead of re-deriving coverage from the label (codex #3591 r19 P1).
        waveguardQualifying: portalRowQualifiesForWaveGuard({
          service_type: s.service_type,
          service_key: s.catalog_service_key,
          service_name: s.catalog_service_name,
          catalog_billing_type: s.catalog_billing_type,
        }),
        // The RESOLVED family key (codex #3591 r58 P1): the portal's plan
        // cards consume this instead of re-classifying a stale label —
        // catalog-over-label, same classifier as the flag above.
        serviceFamily: portalRowWaveGuardFamily({
          service_type: s.service_type,
          service_key: s.catalog_service_key,
          service_name: s.catalog_service_name,
          catalog_billing_type: s.catalog_billing_type,
        }),
        // Catalog display name, surfaced ONLY when catalog identity
        // resolved a DIFFERENT family than the stale label (codex #3591
        // r79 P2): the client prefers it for card titles so a row still
        // labeled "Rodent Trapping" but repointed to the bait program does
        // not title a bait-station card with trapping copy.
        serviceDisplayName: (() => {
          if (!s.catalog_service_name) return null;
          const withCatalog = portalRowWaveGuardFamily({
            service_type: s.service_type,
            service_key: s.catalog_service_key,
            service_name: s.catalog_service_name,
            catalog_billing_type: s.catalog_billing_type,
          });
          const labelOnly = portalRowWaveGuardFamily({ service_type: s.service_type });
          return withCatalog && withCatalog !== labelOnly
            ? normalizeServiceType(s.catalog_service_name)
            : null;
        })(),
        // Self-serve deep link (same page the reminder texts link) — the
        // portal's Reschedule buttons open this instead of drafting an SMS
        // to the office. Same-customer row, so exposing the token here adds
        // no reach beyond what the customer's own texts already carry.
        // Null for legacy pre-backfill rows → the button falls back to SMS.
        rescheduleUrl: s.reschedule_token ? `/reschedule/${s.reschedule_token}` : null,
        // Add-to-calendar deep link — the tokenized public appointment page's
        // /calendar.ics (an ICS spanning the customer-quoted 2-hour arrival
        // window). Same-customer token, same posture as rescheduleUrl above;
        // calendarUrlFor nulls every case that route would 404.
        calendarUrl: calendarVerdictById.get(String(s.id))
          ? groupedCalendarUrl(s, calendarVerdictById.get(String(s.id)))
          : calendarUrlFor(s),
        calendarExpiresAt: calendarExpiryFor(hidden, s, calendarVerdictById.get(String(s.id))
          ? (groupedCalendarUrl(s, calendarVerdictById.get(String(s.id))) ? calendarVerdictById.get(String(s.id)).endsAt.toISOString() : null)
          : calendarExpiresAtFor(s)),
        ...dayOnlyFields(hidden.has(String(s.id))),
      })),
    };
    res.json(projectSchedulePayload(req, payload));
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/schedule/:id/confirm — Customer confirms appointment
// =========================================================================
router.post('/:id/confirm', async (req, res, next) => {
  try {
    // A visit at ANOTHER of the customer's properties is not this session's
    // to confirm (same 404 shape as a foreign id — no info leak).
    const scope = await sessionRecordScope(req);
    const serviceQuery = db('scheduled_services')
      .where({ id: req.params.id, customer_id: req.customerId });
    applyPropertyPredicate(serviceQuery, scope);
    // GATE_VISIT_HOLD: a held visit is not confirmable (the same 404 as an unknown appointment).
    require('../services/visit-hold').excludeHeld(serviceQuery, 'scheduled_services');
    // 'confirmed' too: the office books most visits straight to 'confirmed'
    // with customer_confirmed false, and the app offers Confirm on every row
    // the customer has not confirmed. Refusing those rows 404'd the button.
    const service = await serviceQuery
      .whereIn('status', ['pending', 'rescheduled', 'confirmed'])
      .first();

    if (!service) {
      return res.status(404).json({ error: 'Appointment not found or already confirmed' });
    }

    // A call-created follow-up (visit 2) is dispatch-owned until the office
    // confirms the exact time — the row is hidden from the customer list
    // above; refuse a direct confirm too (same 404 shape, no info leak).
    if (isUnreviewedDispatchOwned(service)) {
      return res.status(404).json({ error: 'Appointment not found or already confirmed' });
    }

    // A visit Quick Move handed to the customer has a placeholder date and no
    // time: it is picked through the reschedule link, never confirmed (a
    // confirmation would hold it out of the Auto-Dispatch booking its text
    // promised).
    if (awaitingCustomerPick(service)) return res.status(409).json(AWAITING_PICK_REFUSAL);

    const officeConfirmed = service.status === 'confirmed';
    // An office-review booking (outbound callback, voice agent) the office
    // confirmed still owes its activation legs while customer_confirmed is
    // unset: that stamp is their receipt and retry rail
    // (outbound-review-confirm.js), so the customer must not write it.
    if (officeConfirmed && !service.customer_confirmed
      && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(service.source_action)) {
      return res.status(404).json({ error: 'Appointment not found or already confirmed' });
    }

    // The slot the app showed (date + windowStart, echoed from GET / or
    // GET /next), compared the way the token page compares its own. A
    // customer confirm takes the visit out of Auto-Dispatch (eligibility.js
    // CUSTOMER_CONFIRMED), so it must land on the time the customer saw, not
    // on one a move wrote after the page loaded. Required for a confirmed
    // row (that path never worked, so no older client relies on it);
    // checked for a pending row whenever the client sends it.
    // A day-only visit shows no hour, so the app echoes none: shownSlotFor fills the row's current start in (part C1).
    const shown = await shownSlotFor(db, service, req.body || {});
    if ((officeConfirmed || shown.date != null)
      && !require('./appointment-public').slotMatchesShown(service, shown)) {
      return res.status(409).json({
        error: 'This appointment changed before it could be confirmed. Refresh to see the latest status.',
      });
    }

    // A second tap (another device, a stale card) on a visit the customer
    // already confirmed at this slot is a success, not an error.
    if (officeConfirmed && service.customer_confirmed) {
      return res.json({ success: true, message: 'Appointment confirmed' });
    }

    // The staff board can move this visit after the read above. Gate the write
    // on the customer and status we actually observed so a stale portal click
    // cannot revive a cancelled/completed visit (or overwrite an in-progress
    // transition).
    // DELIBERATELY single-row (codex #3609 r28 P1): the portal lists a
    // grouped stop's members as SEPARATE rows, so this confirm applies to
    // exactly the row the customer clicked. A silent sibling fan-out here
    // would act on membership the customer was never shown and that this
    // route cannot prove (no membership key); the token appointment page —
    // which presents the stop as one appointment and proves the shown set
    // under the stop lock — is the grouped-confirm surface.
    const updatedCount = await db('scheduled_services')
      .where({
        id: req.params.id,
        customer_id: req.customerId,
        status: service.status,
        // The observed membership is part of the CAS: a row grouped or split
        // since the read misses (knex renders null as IS NULL) and the
        // customer refreshes, instead of a stale confirm landing.
        visit_id: service.visit_id || null,
        // GATE_VISIT_HOLD: a hold that committed after the read stops the confirm (the other CAS columns still match a held row).
        ...(require('../services/visit-hold').visitHoldLive() ? { held_at: null } : {}),
        // The observed PROPERTY too (codex #4207 r1): staff can move the
        // visit to another of the customer's houses between the scoped read
        // and this write; a confirm scoped to the old house must then miss,
        // not land on the newly assigned property.
        property_id: service.property_id || null,
        // The observed SLOT too: a move between the read and this write
        // keeps a confirmed row's status, so only the slot can tell.
        scheduled_date: service.scheduled_date ?? null,
        window_start: service.window_start ?? null,
      })
      // A hand-off landing after the read keeps the status, so the CAS above
      // would still match: never confirm a row now waiting for the pick.
      .where((q) => q.whereNull('customer_pick_by').orWhereNotNull('window_start'))
      // An office-confirmed row records only the customer's confirmation;
      // confirmed_at (the status transition) stays as written, the same as
      // the token page's staff-confirmed anchor (appointment-public.js).
      .update(officeConfirmed
        ? { customer_confirmed: true, updated_at: new Date() }
        : {
          status: 'confirmed',
          customer_confirmed: true,
          confirmed_at: new Date(),
          updated_at: new Date(),
        });

    if (!updatedCount) {
      return res.status(409).json({
        error: 'This appointment changed before it could be confirmed. Refresh to see the latest status.',
      });
    }

    logger.info(`Appointment confirmed by customer: ${req.params.id}`);

    res.json({ success: true, message: 'Appointment confirmed' });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
function buildRescheduleRequestInsert(req, service, scope, preferredDate, notes) {
  const contactSender = require('../services/service-contact-events').contactSenderOf(req.contactSession);
  const propertyId = service.property_id
    ? String(service.property_id)
    : (scope?.property?.is_primary === true && scope.property.id ? String(scope.property.id) : null);
  return {
    customer_id: req.customerId,
    category: 'schedule_change',
    subject: `Reschedule request: ${normalizeServiceType(service.service_type)}`,
    description: [
      `Appointment ${service.id}: ${normalizeServiceType(service.service_type)} on ${service.scheduled_date}`,
      preferredDate ? `Preferred date: ${preferredDate}` : null,
      notes ? `Customer notes: ${notes}` : null,
    ].filter(Boolean).join('\n'),
    urgency: 'routine',
    photos: JSON.stringify([]),
    status: 'new',
    source: 'customer_portal_reschedule',
    ...(propertyId || contactSender ? { metadata: JSON.stringify({
      ...(propertyId ? { propertyId, scheduledServiceId: String(service.id) } : {}), contactSender,
    }) } : {}),
  };
}

// POST /api/schedule/:id/reschedule — Customer requests reschedule
// =========================================================================
router.post('/:id/reschedule', async (req, res, next) => {
  try {
    // Floor "now" to the start of the current EASTERN day. A date-only ISO
    // preferredDate parses as UTC midnight, so a UTC floor rejected "today"
    // from 7/8 p.m. ET onward (UTC had already rolled to tomorrow); the ET
    // floor accepts today all evening while yesterday still fails.
    const todayStartEt = new Date(`${etDateString()}T00:00:00Z`);

    const schema = Joi.object({
      preferredDate: Joi.date().iso().min(todayStartEt).optional(),
      notes: Joi.string().trim().max(500).optional(),
    });

    const { preferredDate, notes } = await schema.validateAsync(req.body);
    // Saved-property scope (GATE_APP_PROPERTY_SCOPE): a visit at another of
    // the customer's properties is not this session's to reschedule.
    const scope = await sessionRecordScope(req);

    // Streamline: stop flipping the visit to status='rescheduled'. That
    // status removes the visit from dispatch and nothing ever re-books it —
    // the request rides the service_requests row and the admin alert while
    // the visit STAYS on the books at its current date until someone
    // actually moves it. COMPOSITE fail-closed predicate (same as the list
    // payload's overlayHandoff): the streamline rides on top of the
    // self-serve surface, so killing EITHER gate restores the legacy flip.
    const { isEnabled } = require('../config/feature-gates');
    const keepOnBooks = isEnabled('reserviceStreamline')
      && require('../services/reservice-scheduler').reserviceSelfServeEnabled();

    // Lock the row before deriving the appended notes and changing status.
    // This preserves DB timestamp precision and makes an earlier staff edit
    // finish before we read it. A separate durable service_requests row below
    // ensures a later queued staff write cannot erase the customer's request.
    const outcome = await db.transaction(async (trx) => {
      const serviceQuery = trx('scheduled_services')
        .where({ id: req.params.id, customer_id: req.customerId });
      applyPropertyPredicate(serviceQuery, scope);
      // GATE_VISIT_HOLD: a held visit is hidden from the customer's schedule and cannot take a portal reschedule request.
      require('../services/visit-hold').excludeHeld(serviceQuery, 'scheduled_services');
      const service = await serviceQuery
        .whereIn('status', ['pending', 'confirmed'])
        .forUpdate()
        .first();

      if (!service) {
        return { statusCode: 404, error: 'Appointment not found' };
      }

      // Same dispatch-owned guard as list/confirm: a call-created follow-up
      // dispatch hasn't confirmed yet is hidden from the customer, so a
      // direct reschedule against its id must refuse too (same 404 shape,
      // no info leak).
      if (isUnreviewedDispatchOwned(service)) {
        return { statusCode: 404, error: 'Appointment not found' };
      }

      const updatedCount = await trx('scheduled_services')
        .where({
          id: req.params.id,
          customer_id: req.customerId,
          status: service.status,
          ...(require('../services/visit-hold').visitHoldLive() ? { held_at: null } : {}),
        })
        .update({
          ...(keepOnBooks ? {} : { status: 'rescheduled', customer_confirmed: false }),
          notes: notes
            ? `${service.notes ? service.notes + ' | ' : ''}RESCHEDULE REQUEST: ${notes}${preferredDate ? ` (preferred: ${preferredDate})` : ''}`
            : service.notes,
          updated_at: new Date(),
        });

      if (!updatedCount) {
        return {
          statusCode: 409,
          error: 'This appointment changed before the request was submitted. Refresh to see the latest status.',
        };
      }


      // Keep the customer intent in the staff request queue as the durable,
      // append-only receipt. Appointment editors have independent write paths,
      // so status/notes alone cannot be the sole record of this request.
      // With keepOnBooks the visit stays 'pending'/'confirmed', so a
      // lost-response retry or double-click passes the lookup again — an
      // existing OPEN request for the SAME appointment absorbs the resubmit
      // (notes above still captured the new text) instead of minting a
      // duplicate row + duplicate admin alert. Legacy mode needs no guard:
      // the status flip itself blocks the second pass.
      let deduped = false;
      if (keepOnBooks) {
        const existingOpen = await trx('service_requests')
          .where({ customer_id: req.customerId, category: 'schedule_change' })
          .whereNotIn('status', ['resolved', 'closed', 'cancelled'])
          .where('description', 'like', `Appointment ${service.id}:%`)
          .first();
        deduped = !!existingOpen;
        // A resubmit that REVISES the intent (new preferred date / new notes)
        // must not be silently absorbed — fold it into the open request row
        // so staff see the latest ask (codex P2: a preferred-date-only
        // resubmission touched neither the visit notes nor the request).
        if (existingOpen && (preferredDate || notes)) {
          const updateLines = [
            `Customer updated ${etDateString()}:`,
            preferredDate ? `Preferred date: ${preferredDate}` : null,
            notes ? `Customer notes: ${notes}` : null,
          ].filter(Boolean);
          await trx('service_requests').where({ id: existingOpen.id }).update({
            description: `${existingOpen.description || ''}\n${updateLines.join('\n')}`.trim(),
            updated_at: new Date(),
          });
        }
      }
      let request;
      if (!deduped) {
        [request] = await trx('service_requests')
          .insert(buildRescheduleRequestInsert(req, service, scope, preferredDate, notes))
          .returning('*');
      }

      return { service, deduped, request };
    });

    // Legacy flip only (!keepOnBooks): the visit just left the books as
    // 'rescheduled' with staff expected to rebook it — PARK any one-time
    // card hold so the consent follows the rebooked visit (owner ruling
    // 2026-08-26; gated inside the service — GATE_CARD_HOLD_PARK_ON_CANCEL
    // off leaves this flow byte-identical). Best-effort: a customer-facing
    // request must never fail on hold bookkeeping.
    if (!keepOnBooks && outcome && !outcome.error && !outcome.statusCode) {
      try {
        const CardHolds = require('../services/estimate-card-holds');
        await CardHolds.handleCardHoldCancellation({ scheduledServiceId: req.params.id, intent: 'reschedule_request' });
      } catch (holdErr) {
        require('../services/logger').warn(`[schedule] reschedule-request hold park failed for ${req.params.id}: ${holdErr.message}`);
      }
      // Visit-group seam (codex #3590 r6): the legacy-mode flip to
      // 'rescheduled' (awaiting re-placement, stale stop) must leave its
      // grouped visit like every other stop change. Post-commit +
      // best-effort inside the helper; no-op for ungrouped rows.
      try {
        await require('../services/visit-groups').handleChildStopChanged(req.params.id);
      } catch (vgErr) {
        require('../services/logger').warn(`[schedule] visit-group seam failed for ${req.params.id}: ${vgErr.message}`);
      }
    }


    if (outcome.error) {
      return res.status(outcome.statusCode).json({ error: outcome.error });
    }
    const { service, deduped, request } = outcome;

    logger.info(`Reschedule requested by customer: ${req.params.id}${deduped ? ' (absorbed into open request)' : ''}`);

    // A resubmit absorbed by an existing open request already has its alert —
    // answer success without a second notification.
    if (deduped) {
      return res.json({
        success: true,
        message: 'Reschedule request submitted. Our team will contact you to confirm a new date.',
      });
    }

    // Only a newly committed request gets a receipt. The shared sender owns
    // App eligibility, event identity and any deferred delivery.
    try {
      await require('../services/request-app-notifications').send({ customerId: req.customerId, request, received: true });
    } catch (appErr) {
      logger.error(`Failed to send App receipt for reschedule request ${request.id}: ${appErr.message}`);
    }

    // The durable status/notes update is authoritative. Surface it in the
    // operator notification feed and page the admin phones once the bell exists.
    await notifyPortalReschedule({
      customer: req.customer,
      customerId: req.customerId,
      service,
      request,
      preferredDate,
      notes,
    });

    res.json({
      success: true,
      message: 'Reschedule request submitted. Our team will contact you to confirm a new date.',
    });
  } catch (err) {
    next(err);
  }
});

async function notifyPortalReschedule({ customer, customerId, service, request, preferredDate, notes }) {
  try {
    const customerName = [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || 'Customer';
    const link = `/admin/dispatch?tab=schedule&date=${encodeURIComponent(dateOnlyStamp(service.scheduled_date))}&appointment=${encodeURIComponent(service.id)}`;
    const notification = await NotificationService.notifyAdmin(
      'schedule',
      `Reschedule request from ${customerName}`,
      `${normalizeServiceType(service.service_type)} on ${service.scheduled_date}` +
        (preferredDate ? `\nPreferred date: ${preferredDate}` : '') +
        (notes ? `\nNotes: ${notes}` : ''),
      {
        bell: true,
        dedupeKey: `portal-reschedule:${request.id}`,
        icon: '📅',
        // The dispatch page opens the visit's detail sheet from ?appointment=
        // on ?date= (nothing reads ?serviceId=).
        link,
        metadata: {
          requestId: request.id,
          scheduledServiceId: service.id,
          customerId,
          preferredDate: preferredDate || null,
        },
      },
    );
    if (!notification) {
      logger.error(`Admin notification did not persist for reschedule request ${service.id}`);
      return;
    }
    if (notification.id && !notification.suppressed && !notification.deduped) {
      const { pushPortalAsk, shortName } = require('../services/portal-ask-push');
      void pushPortalAsk({
        itemKey: `request:${request.id}`,
        title: 'Answer a portal reschedule request',
        body: `${shortName(customer?.first_name, customer?.last_name)} requested to reschedule a visit`,
        link,
        customerId,
      });
    }
  } catch (notificationErr) {
    logger.error(`Failed to notify staff about reschedule request ${service.id}: ${notificationErr.message}`);
  }
}

// =========================================================================
// GET /api/schedule/next — Get the next upcoming service
// =========================================================================
// Every property on the account with its next visit — the Visits tab's
// property picker and "next visit at each property" chips for accounts that
// own more than one profile. One row per property (primary first), `next`
// null when nothing is on the calendar. Same status / dispatch-owned guards
// as GET /next; intentionally lean (no ics / reschedule links — those stay
// per-property behind the session switch).
router.get('/account-next', async (req, res, next) => {
  try {
    // Same `days` horizon as GET / (default 90): a visit beyond it is not on
    // the property's Visits tab, so it must not appear as that property's
    // "next visit" either (codex r2 P2).
    const { value, error } = listQuerySchema.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const cutoffDate = etDateString(addETDays(new Date(), value.days));
    const ids = await accountPropertyIds(req);
    const properties = await db('customers')
      .whereIn('id', ids)
      .select('id', 'profile_label', 'is_primary_profile', 'address_line1', 'address_line2', 'city', 'state', 'zip')
      .orderBy('is_primary_profile', 'desc')
      .orderBy('profile_label', 'asc');
    const rows = await require('../services/visit-hold').excludeHeld(db('scheduled_services')
      .whereIn('scheduled_services.customer_id', ids), 'scheduled_services')
      .whereIn('scheduled_services.status', ['pending', 'confirmed'])
      .where(customerVisibleBookingWhere)
      .where('scheduled_services.scheduled_date', '>=', etDateString())
      .where('scheduled_services.scheduled_date', '<=', cutoffDate)
      .select('scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.window_end', 'scheduled_services.service_type', 'scheduled_services.status', 'scheduled_services.customer_confirmed', 'scheduled_services.customer_pick_by')
      .orderBy('scheduled_services.scheduled_date', 'asc')
      .orderBy('scheduled_services.window_start', 'asc');
    const nextByCustomer = new Map();
    for (const row of rows) {
      const key = String(row.customer_id);
      if (!nextByCustomer.has(key)) nextByCustomer.set(key, row);
    }
    // GATE_DAY_ONLY_PROMISE (part C1): ONE bulk read, for the visits this payload shows.
    const [hidden, told] = await Promise.all([dayOnlyIds(db, [...nextByCustomer.values()]), toldStarts(db, [...nextByCustomer.values()])]);
    res.json({
      properties: properties.map((p) => {
        const n = nextByCustomer.get(String(p.id)) || null;
        return {
          id: p.id,
          profileLabel: p.profile_label || (p.is_primary_profile ? 'Primary' : 'Service property'),
          isPrimaryProfile: p.is_primary_profile === true,
          address: { line1: p.address_line1, line2: p.address_line2, city: p.city, state: p.state, zip: p.zip },
          next: n ? {
            id: n.id,
            date: n.scheduled_date,
            ...timeFieldsFor(hidden, n, told),
            customerPickBy: customerPickByIso(n),
            serviceType: normalizeServiceType(n.service_type),
            status: n.status,
            customerConfirmed: n.customer_confirmed === true,
            ...dayOnlyFields(hidden.has(String(n.id))),
          } : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// Saved-property twin of /account-next (GATE_APP_PROPERTY_SCOPE): one row per
// UNIFIED entry — (profile, saved property) — with that entry's next visit.
// Visits are assigned by the same reading as the visit rule
// (assignVisitsToEntries). Lean by design: key + ids + next; the client
// already holds the entries from GET /auth/properties?scope=saved.
// Gate off → 404 (the saved-property client never asks while dark).
router.get('/properties-next', async (req, res, next) => {
  try {
    if (!appPropertyScopeEnabled()) return res.status(404).json({ error: 'Not available' });
    const { value, error } = listQuerySchema.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const cutoffDate = etDateString(addETDays(new Date(), value.days));
    const { properties: entries } = await accountSavedProperties(req);
    const ids = [...new Set(entries.map((e) => e.customerId))];
    const rows = ids.length ? await require('../services/visit-hold').excludeHeld(db('scheduled_services')
      .whereIn('scheduled_services.customer_id', ids), 'scheduled_services')
      .whereIn('scheduled_services.status', ['pending', 'confirmed'])
      // Same dispatch-owned guard as GET / and GET /next.
      .where(customerVisibleBookingWhere)
      .where('scheduled_services.scheduled_date', '>=', etDateString())
      .where('scheduled_services.scheduled_date', '<=', cutoffDate)
      .select(
        'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.property_id',
        'scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.window_end',
        'scheduled_services.service_type', 'scheduled_services.status', 'scheduled_services.customer_confirmed',
        'scheduled_services.customer_pick_by',
      )
      .orderBy('scheduled_services.scheduled_date', 'asc')
      .orderBy('scheduled_services.window_start', 'asc') : [];
    const nextByKey = assignVisitsToEntries(entries, rows);
    // GATE_DAY_ONLY_PROMISE (part C1): ONE bulk read, for the visits this payload shows.
    const [hidden, told] = await Promise.all([dayOnlyIds(db, [...nextByKey.values()].filter(Boolean)), toldStarts(db, [...nextByKey.values()])]);
    res.json({
      properties: entries.map((e) => {
        const n = nextByKey.get(e.key) || null;
        return {
          key: e.key,
          customerId: e.customerId,
          propertyId: e.propertyId,
          next: n ? {
            id: n.id,
            date: n.scheduled_date,
            ...timeFieldsFor(hidden, n, told),
            customerPickBy: customerPickByIso(n),
            serviceType: normalizeServiceType(n.service_type),
            status: n.status,
            customerConfirmed: n.customer_confirmed === true,
            ...dayOnlyFields(hidden.has(String(n.id))),
          } : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// GATE_VISIT_PREP_PHOTOS additive summary for the Next Visit card's
// `prepPhotos` field — the SAME shape and eligibility rule as
// appointment-public.js's own GET payload (via its exported
// deriveVisitPrepEligibility), so the appointment page and the app can never
// disagree about whether a visit currently takes photos. Gate off: `{}` (key
// absent, payload byte-identical to before this lane). Fails soft: a lookup
// error omits the key rather than 500ing the card. `customerActive` comes
// from the authenticated session's own customer row (`req.customer.active`)
// — never re-queried here — since `visitPrepEligibility` needs it and the
// plain `scheduled_services` row this route already read carries no
// `customers` join.
async function appPrepPhotosField(svc, customerActive) {
  if (!visitPrepPhotosLive()) return {};
  try {
    const appointmentPublic = require('./appointment-public');
    const eligibility = await appointmentPublic.deriveVisitPrepEligibility({ ...svc, customer_active: customerActive });
    const summary = await visitPrepService().visitPrepSummary(svc);
    return {
      prepPhotos: {
        eligible: eligibility.eligible,
        photoCount: summary.photoCount,
        photosRemaining: summary.photosRemaining,
      },
    };
  } catch (err) {
    logger.warn(`[schedule] prepPhotos summary failed for ${svc.id}: ${err.message}`);
    return {};
  }
}

router.get('/next', async (req, res, next) => {
  try {
    // Same allProperties escape hatch as GET / (plan-coverage evidence).
    // Never for a contact session — see GET / (codex #6363 r14 P2).
    const allProperties = !req.contactSession && ['1', 'true'].includes(String(req.query?.allProperties || '').toLowerCase());
    const scope = allProperties ? null : await sessionRecordScope(req);
    const nextQuery = db('scheduled_services')
      .where({ 'scheduled_services.customer_id': req.customerId });
    applyPropertyPredicate(nextQuery, scope);
    require('../services/visit-hold').excludeHeld(nextQuery, 'scheduled_services', !allProperties);
    const nextService = await nextQuery
      .whereIn('scheduled_services.status', ['pending', 'confirmed'])
      // Same dispatch-owned guard as the list above: a still-pending,
      // never-confirmed call-created follow-up can't surface as the
      // customer's next appointment (NULL-safe De Morgan legs).
      .where(customerVisibleBookingWhere)
      .where('scheduled_services.scheduled_date', '>=', etDateString())
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .select('scheduled_services.*', 'technicians.name as technician_name')
      .orderBy('scheduled_services.scheduled_date', 'asc')
      .first();

    if (!nextService) {
      // The contact projection applies to the empty answer too (codex #6363
      // r22 P2): the resolved scope would otherwise name the primary
      // property's id (or its closed state) to a client whose scope is off.
      const empty = { propertyScope: allProperties ? undefined : resolvedScopePayload(scope), next: null };
      return res.json(projectNextPayload(req, empty));
    }
    // GATE_DAY_ONLY_PROMISE (part C1): ONE read for this payload (both branches below).
    const [hidden, told] = await Promise.all([dayOnlyIds(db, [nextService]), toldStarts(db, [nextService])]);
    if (allProperties) {
      // Coverage projection only — no reschedule/calendar bearer links.
      return res.json({
        coverageOnly: true,
        next: {
          id: nextService.id,
          date: nextService.scheduled_date,
          ...timeFieldsFor(hidden, nextService, told),
          serviceType: normalizeServiceType(nextService.service_type),
          status: nextService.status,
          isRecurring: nextService.is_recurring === true,
          isCallback: nextService.is_callback === true,
          ...dayOnlyFields(hidden.has(String(nextService.id))),
        },
      });
    }
    // Calendar links remain group-aware for legacy visit_id rows.
    const nextCalVerdict = nextService.visit_id ? await groupedCalendarVerdict(nextService.visit_id) : null;

    const payload = {
      propertyScope: resolvedScopePayload(scope),
      next: {
        id: nextService.id,
        date: nextService.scheduled_date,
        ...timeFieldsFor(hidden, nextService, told),
        customerPickBy: customerPickByIso(nextService),
        serviceType: normalizeServiceType(nextService.service_type),
        status: nextService.status,
        technician: nextService.technician_name,
        customerConfirmed: nextService.customer_confirmed,
        // Plan-coverage signals so the portal can distinguish a recurring WaveGuard
        // visit from a one-time visit or a free re-service callback.
        isRecurring: nextService.is_recurring === true,
        isCallback: nextService.is_callback === true,
        // Self-serve deep link — see the list route's note above.
        rescheduleUrl: nextService.reschedule_token ? `/reschedule/${nextService.reschedule_token}` : null,
        // Same contract as the list payload above.
        calendarUrl: nextCalVerdict ? groupedCalendarUrl(nextService, nextCalVerdict) : calendarUrlFor(nextService),
        calendarExpiresAt: calendarExpiryFor(hidden, nextService, nextCalVerdict
          ? (groupedCalendarUrl(nextService, nextCalVerdict) ? nextCalVerdict.endsAt.toISOString() : null)
          : calendarExpiresAtFor(nextService)),
        // GATE_VISIT_PREP_PHOTOS (dark): additive only. Gate off = key
        // absent, payload byte-identical to before this lane.
        ...(await appPrepPhotosField(nextService, req.customer?.active === true)),
        // GATE_MUD_DAUBER_ADDON: key absent when nests are not offered on this visit.
        ...(await nestAddon.nestField(nextService.id)),
        ...dayOnlyFields(hidden.has(String(nextService.id))),
      },
    };
    res.json(projectNextPayload(req, payload));
  } catch (err) {
    next(err);
  }
});

// The columns visit-prep eligibility/creation needs off a scheduled_services
// row, shared by the pre-check (global pool) and the locked recheck (the
// write's own transaction) below — never a customers join: `customer_active`
// is threaded in separately from the caller (the pre-check from the
// authenticated session's own `req.customer.active`; the recheck from a
// FOR SHARE read taken under the lock, mirroring appointment-public.js's own
// customer-then-visit lock order, Codex r3 P1).
const VISIT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VISIT_PREP_SVC_COLUMNS = [
  'id', 'customer_id', 'technician_id', 'status', 'scheduled_date',
  'window_start', 'window_end', 'service_type', 'is_recurring',
  'recurring_parent_id', 'recurring_pattern', 'visit_id',
  'source_action', 'customer_confirmed', 'property_id',
];

// Locked recheck for the app-authenticated write — the SAME lock order and
// the SAME member-lock + eligibility core as appointment-public.js's own
// reloadEligibleVisitPrepRow (reused via its exported
// reloadEligibleVisitPrepRowCore, never a second copy): the customer row
// FOR SHARE first (a deactivation must wait for this transaction), then the
// scheduled_services row FOR UPDATE, then a fresh reload, then an ownership
// re-check (the row could in principle have been reassigned to another
// customer between the pre-check and the lock — defense in depth; there is
// no token here for a regroup to invalidate, unlike the public route, since
// this route always addresses the SAME scheduled_services id throughout).
async function reloadEligibleVisitPrepRowForApp(id, expectedCustomerId, expectedPropertyId, trx) {
  const customer = await trx('customers').where({ id: expectedCustomerId }).whereNull('deleted_at')
    .forShare().first('id', 'active');
  if (!customer) return null;
  await trx('scheduled_services').where({ id }).forUpdate().first('id');
  const svc = await trx('scheduled_services').where({ id }).first(...VISIT_PREP_SVC_COLUMNS);
  if (!svc || String(svc.customer_id) !== String(expectedCustomerId)) return null;
  // The property the scoped precheck authorized: a staff move to another
  // property between the precheck and this lock invalidates the upload.
  if (String(svc.property_id || '') !== String(expectedPropertyId || '')) return null;
  const appointmentPublic = require('./appointment-public');
  return appointmentPublic.reloadEligibleVisitPrepRowCore(
    { ...svc, customer_active: customer.active === true },
    trx,
  );
}

// POST /:id/prep-photos — customer-authenticated twin of the public token
// route's POST /:token/photos (customer-visit-photos-scope-20260928.md PR 4,
// "app entry"). Reuses visit-prep.js's createVisitPrepSubmission and
// appointment-public.js's exported eligibility/lock/multer/office-notify
// helpers rather than a second copy of any of them. Differences from the
// public route: auth is the logged-in customer (this router's own
// `authenticate`, applied above) instead of a bearer token; the visit must
// belong to THIS customer (the SAME generic 404 an ineligible or gate-off
// visit gets — never a distinguishable 403, so a probed id reveals nothing);
// `property_id` always comes from the VISIT row itself (never the app's
// currently-selected property — the visit is loaded and rechecked by its own
// id throughout, so there is no selection to leak in); `entry` is fixed to
// `'app'`. Gate off, unknown id, or another customer's visit: 404, before
// multer ever touches the body (same ordering the public route uses:
// auth + gate + ownership + eligibility, THEN multer).
// Own limiter for the upload, keyed by the authenticated customer (the
// router's `authenticate` runs first): a customer sends at most a couple of
// times per visit, and the per-visit caps bound storage, but not how often
// a script can retry the pre-check + multipart parse.
const visitPrepAppLimiter = require('express-rate-limit')({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `visit-prep-app:${req.customerId}`,
  message: { error: 'Too many attempts. Please try again in a minute.' },
});

// PUT /:id/nests: the customer sets how many mud dauber nests to remove at their visit (GATE_MUD_DAUBER_ADDON). An unknown,
// foreign or other-property visit is the same 404; the service refuses one that cannot take nests now.
router.put('/:id/nests', nestAddon.customerGuards((req) => `nests-app:${req.customerId}`), async (req, res, next) => {
  try {
    if (!VISIT_ID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Not found' });
    const rowQuery = db('scheduled_services').where({ id: req.params.id, customer_id: req.customerId });
    applyPropertyPredicate(rowQuery, await sessionRecordScope(req));
    if (!(await rowQuery.first('id'))) return res.status(404).json({ error: 'Not found' });
    return res.json({ nests: await nestAddon.setCustomerNests({ visitId: req.params.id, customerId: req.customerId, count: req.body?.count, was: req.body?.was }) });
  } catch (err) { return nestAddon.sendNestError(err, res, next); }
});

router.post(
  '/:id/prep-photos',
  // Gate first: dark is the generic 404 before the limiter or anything else.
  (req, res, next) => (visitPrepPhotosLive() ? next() : res.status(404).json({ error: 'Not found' })),
  visitPrepAppLimiter,
  async (req, res, next) => {
    try {
      // A malformed id would reach the uuid column as a 22P02 (500); it is
      // just another unknown visit (Codex #5306 r2 P2).
      if (!VISIT_ID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Not found' });
      // Saved-property scope (GATE_APP_PROPERTY_SCOPE), same predicate as
      // confirm/reschedule: a visit at another of the customer's properties
      // is not this session's (Codex #5306 r1 P1).
      const scope = await sessionRecordScope(req);
      const rowQuery = db('scheduled_services').where({ id: req.params.id });
      applyPropertyPredicate(rowQuery, scope);
      const row = await rowQuery.first(...VISIT_PREP_SVC_COLUMNS);
      // Ownership gets the SAME generic 404 as an unknown id or a dark gate
      // — a customer probing another customer's visit id must not learn
      // anything from the response.
      if (!row || String(row.customer_id) !== String(req.customerId)) {
        return res.status(404).json({ error: 'Not found' });
      }
      const svc = { ...row, customer_active: req.customer?.active === true };
      const appointmentPublic = require('./appointment-public');
      const eligibility = await appointmentPublic.deriveVisitPrepEligibility(svc);
      if (!eligibility.eligible) return res.status(404).json({ error: 'Not found' });
      req.visitPrepSvc = svc;
      return next();
    } catch (err) {
      return next(err);
    }
  },
  // Multer runs ONLY now — gate, ownership and eligibility have already
  // refused a 404 without ever touching the multipart body.
  (req, res, next) => {
    const appointmentPublic = require('./appointment-public');
    appointmentPublic.visitPrepUpload.array('photos', visitPrepService().VISIT_PREP_LIMITS.photosPerSubmission)(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Each photo must be 5 MB or smaller.' });
      }
      return res.status(400).json({ error: 'Could not read the uploaded photos.' });
    });
  },
  async (req, res, next) => {
    const expectedId = req.visitPrepSvc.id;
    const expectedCustomerId = req.customerId;
    const expectedPropertyId = req.visitPrepSvc.property_id || null;
    try {
      const result = await visitPrepService().createVisitPrepSubmission({
        svc: req.visitPrepSvc,
        files: req.files || [],
        note: req.body?.note,
        topic: req.body?.topic,
        locationOnProperty: req.body?.locationOnProperty,
        entry: 'app',
        // Re-proves eligibility on FRESH state under the stop lock, on the
        // write's own transaction — never the global pool (see the loader
        // above).
        recheck: (trx) => reloadEligibleVisitPrepRowForApp(expectedId, expectedCustomerId, expectedPropertyId, trx),
      });
      // Office feed item — same rule as the public route (scope §5.4 item
      // 2/3): ONE per NEW submission, detached, never awaited, built from
      // the RECHECKED row.
      if (result.created) {
        const appointmentPublic = require('./appointment-public');
        Promise.resolve()
          .then(() => appointmentPublic.notifyOfficeVisitPrepSubmission(result.svc, req.body?.topic))
          .catch((err) => logger.error(`[schedule] visit-prep office item failed for ${result.svc?.id}: ${err.message}`));
      }
      return res.status(result.created ? 201 : 200).json({
        ok: true,
        prepPhotos: {
          eligible: true,
          photoCount: result.summary.photoCount,
          photosRemaining: result.summary.photosRemaining,
          photosAdded: result.stored,
        },
      });
    } catch (err) {
      if (err && err.visitPrep) {
        if (err.statusCode === 404) return res.status(404).json({ error: 'Not found' });
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      return next(err);
    }
  },
);

module.exports = router;
