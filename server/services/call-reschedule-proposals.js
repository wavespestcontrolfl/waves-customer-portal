'use strict';

const crypto = require('crypto');
const { dateOnlyString } = require('../utils/date-only');
const { parseETDateTime, etDateString } = require('../utils/datetime-et');
const { arrivalWindowRange } = require('../utils/sms-time-format');
const { lockTriageCall } = require('../utils/triage-locks');
const { recordAuditEvent } = require('./audit-log');
const { etWallClockOfConfirmedStart } = require('./call-triage-flags');
const { loadCandidates, planRescheduleFromCall, applyReviewedCallReschedule, humanHandledRescheduleCard, ACTIVITY_ACTION } = require('./call-reschedule-apply');

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const openStates = ['open', 'in_progress'];
const ADDRESS_COLUMNS = ['address_line1', 'address_line2', 'city', 'state', 'zip'];
const CUSTOMER_COLUMNS = ['id', 'first_name', 'last_name', 'deleted_at', 'phone', 'secondary_phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone', ...ADDRESS_COLUMNS];
const PROPERTY_COLUMNS = ['id', 'customer_id', ...ADDRESS_COLUMNS, 'updated_at'];

// Display only: keep the raw property identity untouched for the Apply guard.
function proposalAddress(visit, customer) {
  const source = visit.property || (visit.service_address_line1 ? {
    address_line1: visit.service_address_line1, address_line2: visit.service_address_line2,
    city: visit.service_address_city, state: visit.service_address_state, zip: visit.service_address_zip,
  } : customer);
  if (!String(source?.address_line1 || '').trim()) return null;
  return Object.fromEntries(ADDRESS_COLUMNS.map((field) => [field, source[field] || null]));
}

function exactAppointmentWindow(date, start, end) {
  const day = date instanceof Date ? date.toISOString().slice(0, 10) : String(date || '').slice(0, 10);
  const instant = (time) => {
    const value = time ? parseETDateTime(`${day}T${String(time).slice(0, 5)}`) : null;
    return value && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
  };
  return { start_at: instant(start), end_at: instant(end) };
}

function overlapSummary(rows) {
  const appointments = (rows || []).map((row) => ({
    id: row.conflict_id,
    scheduled_date: row.conflict_date,
    current_window: exactAppointmentWindow(row.conflict_date, row.conflict_start, row.conflict_end),
    status: row.status,
    service_name: row.warning || row.service_type || 'Service',
  })).sort((a, b) => a.scheduled_date.localeCompare(b.scheduled_date)
    || String(a.current_window.start_at || '').localeCompare(String(b.current_window.start_at || ''))
    || String(a.id).localeCompare(String(b.id)));
  return { count: appointments.length, appointments };
}

function recurringConflicts(rows, selectedId) {
  const byOccurrence = new Map();
  for (const row of rows) {
    if (row.target_id === selectedId) continue;
    if (!byOccurrence.has(row.target_id)) byOccurrence.set(row.target_id, {
      occurrenceId: row.target_id, date: row.target_date, appointments: [],
    });
    byOccurrence.get(row.target_id).appointments.push({ id: row.conflict_id,
      service_name: row.warning || row.service_type || 'Service', status: row.status,
      window_start: row.conflict_start, window_end: row.conflict_end });
  }
  return [...byOccurrence.values()];
}

function reviewedMoves(selected, plan, series) {
  if (!series.occurrences?.length) return [{ id: selected.id, fromDate: selected.scheduled_date, toDate: plan.newDate }];
  return series.occurrences.map((row) => ({ id: row.id, fromDate: row.from_date, toDate: row.to_date }));
}

async function hasLinkedFollowUps(conn, moves) {
  const { planCallFollowUpShift } = require('./call-booking-catalog');
  for (const move of moves) {
    if ((await planCallFollowUpShift({ conn, parentServiceId: move.id, fromDate: move.fromDate, toDate: move.toDate })).length) return true;
  }
  return false;
}

function proposalEvidence(v2, transcript) {
  const quotes = (v2?.evidence || []).filter((e) => e.field_path === '/scheduling/proposed_start_at' && e.speaker === 'caller');
  const turns = String(transcript || '').split('\n').map((line) => line.match(/^\s*(caller|customer)\s*:\s*(.*)$/i))
    .filter(Boolean).map((m) => norm(m[2]));
  // Match evidence to the labelled transcript, whose labels may be inferred.
  // This is review evidence, not independent verification of the speaker.
  return quotes.find((e) => norm(e.quote).length >= 8 && turns.some((t) => t.includes(norm(e.quote))))?.quote || null;
}

function customerWindow(date, start) {
  if (!date || !start) return null;
  const day = date instanceof Date ? date.toISOString().slice(0, 10) : String(date).slice(0, 10);
  const range = arrivalWindowRange(start);
  const match = range?.match(/^(\d{2}:\d{2})-(\d{2}:\d{2})$/);
  if (!match) return null;
  const startMinutes = Number(match[1].slice(0, 2)) * 60 + Number(match[1].slice(3));
  const endMinutes = Number(match[2].slice(0, 2)) * 60 + Number(match[2].slice(3));
  const [year, month, dateOfMonth] = day.split('-').map(Number);
  const endDay = endMinutes <= startMinutes
    ? new Date(Date.UTC(year, month - 1, dateOfMonth + 1)).toISOString().slice(0, 10) : day;
  const startAt = parseETDateTime(`${day}T${match[1]}`);
  const endAt = parseETDateTime(`${endDay}T${match[2]}`);
  if (!startAt || !endAt || Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) return null;
  return { start_at: startAt.toISOString(), end_at: endAt.toISOString() };
}

async function stageProposal(conn, { callId, procGeneration = null, now = new Date(), retireOnly = false } = {}) {
  if (!callId) return { staged: false };
  return conn.transaction(async (trx) => {
    await lockTriageCall(trx, callId);
    const call = await trx('call_log').where({ id: callId }).forUpdate().first();
    if (!call || call.processing_token
      || (procGeneration != null && Number(call.processing_generation) !== Number(procGeneration))) return { staged: false };
    const retire = async () => {
      const card = await trx('triage_items').where({ call_log_id: callId, reason_code: 'reschedule_or_cancel', status: 'open' })
        .whereNull('assigned_to').whereRaw("payload->'reschedule_proposal' IS NOT NULL").forUpdate().first('id', 'payload');
      if (card) {
        const payload = typeof card.payload === 'string' ? JSON.parse(card.payload) : { ...(card.payload || {}) };
        delete payload.reschedule_proposal;
        await trx('triage_items').where({ id: card.id }).update({ payload, updated_at: new Date() });
      }
      return { staged: false };
    };
    if (retireOnly) return retire();
    if (!call.customer_id || call.v2_extraction_status !== 'valid') return retire();
    const v2 = call.ai_extraction_enriched;
    if (v2?.meta?.is_spam || v2?.meta?.is_voicemail || v2?.scheduling?.status !== 'reschedule_requested'
      || v2.scheduling.agent_committed_booking === true || v2.scheduling.confirmed_start_at) return retire();
    const proposed = v2.scheduling.proposed_start_at;
    const quote = proposalEvidence(v2, call.transcription);
    const requestedAt = new Date(proposed);
    if (!proposed || !Number.isFinite(requestedAt.getTime()) || requestedAt.getTime() <= now.getTime() || !quote) return retire();
    const handled = await trx('activity_log').where({ action: ACTIVITY_ACTION })
      .whereRaw("metadata->>'call_log_id' = ?", [callId]).first('id');
    if (handled) return { staged: false };
    if (await humanHandledRescheduleCard(trx, callId)) return retire();
    const proposal = { version: 1, proposed_start_at: proposed, quote,
      call_generation: call.processing_generation, staged_at: now.toISOString() };
    let card = await trx('triage_items').where({ call_log_id: callId, reason_code: 'reschedule_or_cancel' })
      .whereIn('status', openStates).forUpdate().first();
    if (card) {
      const previous = card.payload?.reschedule_proposal;
      if (previous?.proposed_start_at === proposed && previous?.quote === quote
        && Number(previous.call_generation) === Number(call.processing_generation)) return { staged: true, id: card.id };
      await trx('triage_items').where({ id: card.id }).update({ payload: { ...card.payload, reschedule_proposal: proposal }, updated_at: new Date() });
    } else {
      [card] = await trx('triage_items').insert({ call_log_id: callId, related_customer_id: call.customer_id,
        category: 'time_ambiguous', severity: 'advisory', reason_code: 'reschedule_or_cancel', status: 'open',
        summary: 'The caller requested a new appointment time.', payload: { reschedule_proposal: proposal } }).returning('id');
    }
    await trx('call_log').where({ id: callId }).update({ review_status: 'open', updated_at: new Date() });
    await recordAuditEvent({ actor_type: 'system', action: 'reschedule_proposal_staged', resource_type: 'triage_item',
      resource_id: card.id, metadata: { call_log_id: callId, processing_generation: call.processing_generation }, critical: true, trx });
    return { staged: true, id: card.id };
  });
}

async function visitsForCard(conn, customerId, now, { technicianId = null } = {}) {
  const rawRows = await loadCandidates(conn, customerId, now, { includePast: true });
  const rows = technicianId
    ? rawRows.filter((r) => String(r.technician_id || '') === String(technicianId))
    : rawRows;
  const serviceIds = [...new Set(rows.map((r) => r.service_id).filter(Boolean))];
  const propertyIds = [...new Set(rows.map((r) => r.property_id).filter(Boolean))];
  const [services, properties] = await Promise.all([
    serviceIds.length ? conn('services').whereIn('id', serviceIds).select('id', 'name') : [],
    propertyIds.length ? conn('customer_properties').where({ active: true })
      .whereIn('customer_id', Array.isArray(customerId) ? customerId : [customerId])
      .whereIn('id', propertyIds).select(PROPERTY_COLUMNS) : [],
  ]);
  return rows.map((r) => ({ ...r, service_name: services.find((s) => s.id === r.service_id)?.name || 'Service',
    property: properties.find((p) => p.id === r.property_id && p.customer_id === r.customer_id) || null, current_window: customerWindow(r.scheduled_date, r.window_start) }));
}

function formatProposalRow(row, visitsByCustomer, todayET) {
  if (row.payload?.cancel_proposal && !row.payload?.reschedule_proposal) {
    row.card_kind = 'cancel_proposal';
    row.one_tap_action = 'confirm_cancel';
    row.proposal = row.payload.cancel_proposal;
    delete row.payload;
    const candidates = (visitsByCustomer.get(row.customer_id) || [])
      .filter((visit) => {
        const d = dateOnlyString(visit.scheduled_date);
        return Boolean(d && d >= todayET);
      });
    const requestedDate = dateOnlyString(row.proposal.requested_date);
    const soleDateMatches = candidates.length === 1
      && (!requestedDate || dateOnlyString(candidates[0].scheduled_date) === requestedDate);
    row.matched_visit_id = soleDateMatches ? candidates[0].id : null;
    row.candidates = candidates.map((visit) => {
      const { id, status, scheduled_date, current_window, service_name, property } = visit;
      return { id, status, scheduled_date, current_window, service_name, property, display_address: proposalAddress(visit, row) };
    });
    for (const field of ADDRESS_COLUMNS) delete row[field];
    return row;
  }
  row.card_kind = 'reschedule_proposal';
  row.proposal = row.payload.reschedule_proposal;
  row.skip_reason = row.payload.reschedule_apply?.skipped || 'agent_did_not_commit';
  delete row.payload;
  row.candidates = visitsByCustomer.get(row.customer_id) || [];
  const requested = etWallClockOfConfirmedStart(row.proposal.proposed_start_at);
  row.matched_visit_id = row.candidates.length === 1 ? row.candidates[0].id : null;
  row.requested_window = requested ? customerWindow(requested.slice(0, 10), requested.slice(11, 16)) : null;
  row.candidates = row.candidates.map((visit) => {
    const { id, status, scheduled_date, current_window, service_name, property } = visit;
    return { id, status, scheduled_date, current_window, service_name, property, display_address: proposalAddress(visit, row) };
  });
  for (const field of ADDRESS_COLUMNS) delete row[field];
  return row;
}

async function listProposals(conn, {
  limit = 100, offset = 0, now = new Date(), customerScope = null, technicianId = null, includeCancelProposals = true,
} = {}) {
  let query = conn('triage_items as t').join('call_log as cl', 'cl.id', 't.call_log_id')
    .join('customers as c', 'c.id', 'cl.customer_id').whereNull('c.deleted_at').whereIn('t.status', openStates)
    .whereRaw(includeCancelProposals
      ? "(t.payload->'reschedule_proposal' IS NOT NULL OR t.payload->'cancel_proposal' IS NOT NULL)"
      : "t.payload->'reschedule_proposal' IS NOT NULL");
  // customerScope: a subquery of customer ids (a technician login's own customers, GATE_TECH_LOGIN_PRIVACY).
  if (customerScope) query = query.whereIn('cl.customer_id', customerScope);
  const rows = await query.orderBy('t.created_at', 'asc').orderBy('t.id').limit(limit).offset(offset)
    .select('t.id', 't.call_log_id', 't.updated_at', 't.payload', 'cl.customer_id', 'cl.created_at as call_at',
      'c.first_name', 'c.last_name', 'c.phone', ...ADDRESS_COLUMNS.map((field) => `c.${field}`));
  const visitsByCustomer = new Map();
  if (rows.length) {
    const visits = await visitsForCard(conn, [...new Set(rows.map((row) => row.customer_id))], now, { technicianId });
    for (const visit of visits) {
      if (!visitsByCustomer.has(visit.customer_id)) visitsByCustomer.set(visit.customer_id, []);
      visitsByCustomer.get(visit.customer_id).push(visit);
    }
  }
  const todayET = etDateString(now);
  for (const row of rows) formatProposalRow(row, visitsByCustomer, todayET);
  return rows;
}

function assertTechnicianOwnsProposalVisits(actor, selected, series, plan) {
  const techScope = require('./technician-visit-scope');
  if (!actor || !techScope.isTechnicianRequest(actor)) return;
  if (!selected || !techScope.technicianVisitRowInScope(actor, selected) || selected.status === 'completed') {
    throw Object.assign(fail('Not assigned to this service', 403), { code: 'service_not_assigned' });
  }
  if (series?.collective || (plan?.seriesMove && selected.is_recurring === true)) {
    throw Object.assign(fail('Only an admin can move a recurring series', 403), { code: 'series_move_admin_only' });
  }
}

async function loadAndValidateProposalVisit(conn, call, customer, card, visitId, now, technicianId) {
  const candidates = await visitsForCard(conn, customer.id, now, { technicianId });
  if (visitId && !candidates.some((visit) => visit.id === visitId)) {
    throw fail('Proposal visit not assigned to you', technicianId ? 403 : 404);
  }
  const selection = visitId || (candidates.length === 1 ? candidates[0].id : null);
  if (!selection) throw fail('Select the appointment discussed on the call', 400);
  const reviewedVisit = candidates.find((visit) => visit.id === selection);
  if (reviewedVisit?.property_id && !reviewedVisit.property) throw fail('The appointment property needs review. Use the schedule editor.');
  if (reviewedVisit && !proposalAddress(reviewedVisit, customer)) throw fail('The appointment address needs review. Use the schedule editor.');
  if (reviewedVisit) reviewedVisit.follow_through_group_eligible = await require('./reschedule-link').hasUnblockedVisitGroup(conn, reviewedVisit.visit_id);
  const v2 = call.ai_extraction_enriched;
  if (!proposalEvidence(v2, call.transcription) || v2.scheduling.proposed_start_at !== card.payload.reschedule_proposal.proposed_start_at) {
    throw fail('The request evidence changed. Review the call.');
  }
  return { candidates, selection, v2 };
}

function buildProposalPreviewSnapshot({ call, customer, selected, card, v2, series, overlap, conflictSnapshot }) {
  return {
    source: digest([call.transcription, v2]),
    customer,
    property: selected.property,
    card_id: card.id,
    updated_at: new Date(card.updated_at).toISOString(),
    generation: call.processing_generation,
    visit_id: selected.id,
    from: {
      date: selected.scheduled_date, start: selected.window_start, end: selected.window_end,
      duration: selected.estimated_duration_minutes, status: selected.status, property_id: selected.property_id,
      service_id: selected.service_id, service_type: selected.service_type, service_name: selected.service_name,
      visit_id: selected.visit_id, is_recurring: selected.is_recurring, source_action: selected.source_action,
      customer_confirmed: selected.customer_confirmed, self_booking_id: selected.self_booking_id,
      service_address_line1: selected.service_address_line1, service_address_line2: selected.service_address_line2,
      service_address_city: selected.service_address_city, service_address_state: selected.service_address_state,
      service_address_zip: selected.service_address_zip,
    },
    target: v2.scheduling.proposed_start_at,
    series,
    overlap,
    conflictSnapshot,
  };
}

async function assertTechnicianOwnsProposalMoves(trx, technicianId, customerId, moves) {
  const affectedIds = [...new Set(moves.map((m) => m.id).filter(Boolean))];
  if (!technicianId || !affectedIds.length) return;
  const affectedRows = await trx('scheduled_services').whereIn('id', affectedIds).orderBy('id').forUpdate().select('id', 'technician_id', 'customer_id');
  if (affectedRows.length !== affectedIds.length
    || affectedRows.some((r) => String(r.technician_id || '') !== String(technicianId) || String(r.customer_id || '') !== String(customerId))) {
    throw fail('One or more affected visits are no longer assigned to you.', 403);
  }
}

function isProposalStateStale({ liveCard, card, liveCall, customer, liveCustomer, selected, liveProperty, call, v2 }) {
  return !liveCard || !openStates.includes(liveCard.status)
    || new Date(liveCard.updated_at).getTime() !== new Date(card.updated_at).getTime()
    || !liveCall || liveCall.processing_token || liveCall.v2_extraction_status !== 'valid'
    || liveCall.customer_id !== customer.id || !liveCustomer || liveCustomer.deleted_at
    || (selected.property && !liveProperty)
    || digest(liveCustomer) !== digest(customer) || digest(liveProperty) !== digest(selected.property)
    || digest([liveCall.transcription, liveCall.ai_extraction_enriched]) !== digest([call.transcription, v2])
    || Number(liveCall.processing_generation) !== Number(call.processing_generation);
}

async function previewProposal(conn, id, { visitId, actor = null, now = new Date(), rebooker = null, technicianId = null } = {}) {
  const card = await conn('triage_items').where({ id }).whereIn('status', openStates).first();
  if (!card?.payload?.reschedule_proposal) throw fail('Proposal is no longer open', 404);
  const call = await conn('call_log').where({ id: card.call_log_id }).first();
  if (!call?.customer_id || call.processing_token || call.v2_extraction_status !== 'valid'
    || Number(call.processing_generation) !== Number(card.payload.reschedule_proposal.call_generation)) {
    throw fail('The call changed. Refresh the proposal.');
  }
  const customer = await conn('customers').where({ id: call.customer_id }).first(CUSTOMER_COLUMNS);
  if (!customer || customer.deleted_at) throw fail('The customer is no longer active. Review this request in the schedule.');
  const { candidates, selection, v2 } = await loadAndValidateProposalVisit(conn, call, customer, card, visitId, now, technicianId);
  const plan = planRescheduleFromCall({ v2, call, customer, candidates, now, humanOverride: { visitId: selection } });
  if (plan.action === 'skip') throw fail(`This request needs the schedule editor: ${plan.reason.replace(/_/g, ' ')}`);
  const selected = candidates.find((visit) => visit.id === selection);
  const mover = rebooker || require('./rebooker');
  // previewSeriesMove itself previews a lawn rounds one-off (size rule) as a single move.
  const series = mover.collectiveMoveGateOn()
    ? await mover.previewSeriesMove(selection, plan.newDate, plan.newWindow, { conn, adminWindowRules: true, overlapAdvisory: true }) : { collective: false };
  assertTechnicianOwnsProposalVisits(actor, selected, series, plan);
  const conflictSnapshot = series.collective ? series.conflictSnapshot
    : await mover.previewMoveConflicts(selection, plan.newDate, plan.newWindow, {
      conn, adminWindowRules: true, overlapAdvisory: true, seriesPolicy: 'single',
    });
  const overlap = overlapSummary(conflictSnapshot.filter((row) => row.target_id === selection));
  if (series.collective) {
    series.conflicts = recurringConflicts(conflictSnapshot, selection);
    series.conflictCount = series.conflicts.length;
  }
  const moves = reviewedMoves(selected, plan, series);
  if (await hasLinkedFollowUps(conn, moves)) {
    throw fail('This visit has a linked follow-up. Use Pick another time to review both appointments together.');
  }
  const snapshot = buildProposalPreviewSnapshot({ call, customer, selected, card, v2, series, overlap, conflictSnapshot });
  return { preview_hash: digest(snapshot), card, call, customer, candidates, v2, plan, selected, series,
    overlap, conflictSnapshot, displayAddress: proposalAddress(selected, customer) };
}

async function applyProposal(conn, id, { actorId, actor = null, visitId, previewHash, now = new Date(), rebooker = null, technicianId = null } = {}) {
  if (!previewHash) throw fail('Preview the requested move first', 400);
  const preview = await previewProposal(conn, id, { visitId, actor, now, rebooker, technicianId });
  if (preview.preview_hash !== previewHash) throw fail('The appointment or recurring plan changed. Refresh the preview.');
  const { call, card, customer, candidates, v2, series, selected } = preview;
  return applyReviewedCallReschedule({
    conn, call, customer, candidates, v2, visitId: selected.id, actorId, actor, now, rebooker,
    operationKey: `proposal:${id}:${previewHash}`, proposalCardId: id,
    occurrenceIds: series.occurrenceIds || [], occurrences: series.occurrences,
    conflictSnapshot: preview.conflictSnapshot,
    guard: async (trx) => {
      const moves = reviewedMoves(selected, preview.plan, series);
      await assertTechnicianOwnsProposalMoves(trx, technicianId, customer.id, moves);
      if (await hasLinkedFollowUps(trx, moves)) {
        throw fail('A linked follow-up appeared. Review both appointments from the schedule.');
      }
      await lockTriageCall(trx, call.id);
      const liveCall = await trx('call_log').where({ id: call.id }).forUpdate().first();
      const liveCard = await trx('triage_items').where({ id }).forUpdate().first();
      const staff = await trx('technicians').where({ id: actorId, employment_status: 'active' }).first('id');
      const liveCustomer = await trx('customers').where({ id: customer.id }).forShare().first(CUSTOMER_COLUMNS);
      const liveProperty = selected.property ? await trx('customer_properties')
        .where({ id: selected.property.id, customer_id: customer.id, active: true }).forShare().first(PROPERTY_COLUMNS) : null;
      if (!staff) throw fail('Active staff account required', 403);
      if (isProposalStateStale({ liveCard, card, liveCall, customer, liveCustomer, selected, liveProperty, call, v2 })) {
        throw fail('The proposal changed. Refresh before applying.');
      }
      await trx('triage_items').where({ id }).update({
        status: 'resolved', resolution_source: 'human', assigned_to: actorId,
        resolution_note: 'Requested time applied. Normal appointment reminders continue.', resolved_at: now,
        updated_at: now, related_scheduled_service_id: selected.id,
      });
      const remaining = await trx('triage_items').where({ call_log_id: call.id }).whereIn('status', openStates).first('id');
      await trx('call_log').where({ id: call.id }).update({ review_status: remaining ? 'open' : 'resolved', updated_at: now });
      await recordAuditEvent({
        actor_type: 'technician', actor_id: actorId, action: 'reschedule_proposal_applied',
        resource_type: 'triage_item', resource_id: id,
        metadata: { call_log_id: call.id, scheduled_service_id: selected.id,
          occurrence_ids: series.occurrenceIds || [selected.id], preview_hash: previewHash },
        critical: true, trx,
      });
    },
  });
}

async function dismissProposal(conn, id, { actorId, expectedAt, actorRole } = {}) {
  // Gate rollback stops staging/listing, but must not strand an existing card.
  if (!expectedAt) throw fail('The proposal changed. Refresh before dismissing.');
  const { transitionCore } = require('../routes/admin-triage');
  const result = await transitionCore({
    conn, id, nextStatus: 'dismissed', note: 'Dismissed by staff.', assignedTo: actorId,
    expectedUpdatedAt: expectedAt, requireVersion: true,
    beforeTransition: async (trx) => {
      const live = await trx('triage_items').where({ id }).first('payload');
      if (!live?.payload?.reschedule_proposal && !live?.payload?.cancel_proposal) {
        throw fail('The proposal changed. Refresh before dismissing.');
      }
      if (live?.payload?.cancel_proposal && !live?.payload?.reschedule_proposal && actorRole && actorRole !== 'admin') {
        throw fail('Only an admin can dismiss a cancellation proposal.', 403);
      }
    },
    afterTransition: (trx) => recordAuditEvent({
      actor_type: 'technician', actor_id: actorId, action: 'reschedule_proposal_dismissed',
      resource_type: 'triage_item', resource_id: id, critical: true, trx,
    }),
  });
  if (result.outcome === 'not_found') throw fail('Proposal not found', 404);
  if (result.outcome !== 'ok') throw fail('The proposal changed. Refresh before dismissing.');
  return { dismissed: true };
}

const CANCEL_EVIDENCE_PATHS = new Set([
  '/scheduling/status',
  '/scheduling/moved_appointment_date',
  '/scheduling/moved_appointment_words',
]);
const CANCEL_QUOTE_RE = /\b(?:cancel(?:l?ing|lation)?|skip(?:ping)?|stop(?:ping)?|pause|hold off|don['’]?t come|not coming|won['’]?t need)\b/i;
const NEGATED_CANCEL_RE = /\b(?:don['’]?t|do\s+not|not|never|no|didn['’]?t|won['’]?t|wouldn['’]?t)\s+(?:want\s+to\s+|need\s+to\s+)?(?:cancel(?:l?ing)?|skip(?:ping)?|stop(?:ping)?|pause)\b/i;

function isAffirmativeCancelQuote(quote) {
  const text = String(quote || '');
  return CANCEL_QUOTE_RE.test(text) && !NEGATED_CANCEL_RE.test(text);
}

function cancelProposalEvidence(v2, transcript) {
  const turns = String(transcript || '').split('\n')
    .map((line) => line.match(/^\s*(caller|customer)\s*:\s*(.*)$/i))
    .filter(Boolean)
    .map((m) => ({ raw: m[2].trim(), normalized: norm(m[2]) }));
  const grounded = (q) => {
    const nq = norm(q);
    if (nq.length < 8 || !isAffirmativeCancelQuote(q)) return false;
    // Check negation against the full matched caller turn, not just the extracted substring
    // ("Please don't cancel my Thursday appointment" with substring "cancel my Thursday appointment").
    const matched = turns.find((t) => t.normalized.includes(nq));
    return Boolean(matched && !NEGATED_CANCEL_RE.test(matched.raw));
  };
  const quotes = (v2?.evidence || []).filter((e) => e.speaker === 'caller' && CANCEL_EVIDENCE_PATHS.has(e.field_path));
  const explicit = quotes.find((e) => grounded(e.quote));
  if (explicit) return explicit.quote;
  const fallback = (v2?.evidence || []).find((e) => e.speaker === 'caller' && grounded(e.quote));
  return fallback?.quote || null;
}

const CANCEL_REASON_CODE = 'cancellation_request';
const CANCEL_HANDLED_REASON_CODES = ['cancellation_request', 'reschedule_or_cancel', 'existing_appointment_coordination'];

async function humanHandledCancelCard(trx, callId) {
  const row = await trx('triage_items')
    .where({ call_log_id: callId })
    .whereIn('reason_code', CANCEL_HANDLED_REASON_CODES)
    .where((q) => q.where('status', 'in_progress').orWhere((closed) => closed
      .where('resolution_source', 'human').whereIn('status', ['resolved', 'dismissed'])))
    .first('id');
  return Boolean(row);
}

async function retireUnclaimedCancelProposal(trx, callId) {
  const card = await trx('triage_items').where({ call_log_id: callId, reason_code: CANCEL_REASON_CODE, status: 'open' })
    .whereNull('assigned_to').whereRaw("payload->'cancel_proposal' IS NOT NULL").forUpdate().first('id', 'payload');
  if (card) {
    const payload = typeof card.payload === 'string' ? JSON.parse(card.payload) : { ...(card.payload || {}) };
    delete payload.cancel_proposal;
    await trx('triage_items').where({ id: card.id }).update({ payload, updated_at: new Date() });
  }
  return { staged: false };
}

// Attaches the cancel proposal to the call's canonical `cancellation_request`
// triage card so dropUnneededCallCards never causes a duplicate scheduling card.
async function upsertCancelProposalCard(trx, call, proposal, now) {
  let card = await trx('triage_items').where({ call_log_id: call.id, reason_code: CANCEL_REASON_CODE })
    .whereIn('status', openStates).forUpdate().first();
  if (card) {
    const prev = card.payload?.cancel_proposal;
    if (prev?.quote === proposal.quote && prev?.requested_date === proposal.requested_date
      && Number(prev.call_generation) === Number(call.processing_generation)) return { staged: true, id: card.id };
    await trx('triage_items').where({ id: card.id }).update({
      payload: { ...(card.payload || {}), cancel_proposal: proposal },
      updated_at: now,
    });
  } else {
    [card] = await trx('triage_items').insert({
      call_log_id: call.id, related_customer_id: call.customer_id,
      category: 'time_ambiguous', severity: 'advisory', reason_code: CANCEL_REASON_CODE, status: 'open',
      summary: 'The caller requested to cancel an upcoming appointment.',
      payload: { cancel_proposal: proposal },
    }).returning('id');
  }
  await trx('call_log').where({ id: call.id }).update({ review_status: 'open', updated_at: now });
  await recordAuditEvent({
    actor_type: 'system', action: 'cancel_proposal_staged', resource_type: 'triage_item',
    resource_id: card.id, metadata: { call_log_id: call.id, processing_generation: call.processing_generation },
    critical: true, trx,
  });
  return { staged: true, id: card.id };
}

function qualifiableCancelProposal(call, now) {
  if (!call.customer_id || call.v2_extraction_status !== 'valid') return null;
  const v2 = call.ai_extraction_enriched;
  // Matches the persisted V2 extraction schema scheduling.status enum (`canceled`).
  if (v2?.meta?.is_spam || v2?.meta?.is_voicemail || v2?.scheduling?.status !== 'canceled') return null;
  const quote = cancelProposalEvidence(v2, call.transcription);
  if (!quote) return null;
  return {
    version: 1,
    action: 'confirm_cancel',
    quote,
    requested_date: v2.scheduling.moved_appointment_date || null,
    call_generation: call.processing_generation,
    staged_at: now.toISOString(),
  };
}

// 1-Tap Cancel Proposal Cards (PR C2, $0 spend): attaches an advisory cancel
// proposal to the canonical `cancellation_request` card for staff review.
// NEVER auto-cancels — staff explicitly confirm the cancel action in triage.
async function stageCancelProposal(conn, { callId, procGeneration = null, now = new Date(), retireOnly = false } = {}) {
  if (!callId) return { staged: false };
  return conn.transaction(async (trx) => {
    await lockTriageCall(trx, callId);
    const call = await trx('call_log').where({ id: callId }).forUpdate().first();
    if (!call || call.processing_token
      || (procGeneration != null && Number(call.processing_generation) !== Number(procGeneration))) return { staged: false };
    const proposal = retireOnly ? null : qualifiableCancelProposal(call, now);
    if (!proposal || await humanHandledCancelCard(trx, callId)) {
      return retireUnclaimedCancelProposal(trx, callId);
    }
    return upsertCancelProposalCard(trx, call, proposal, now);
  });
}

async function listCancelProposals(conn, { limit = 100, offset = 0, now = new Date(), customerScope = null, technicianId = null } = {}) {
  let query = conn('triage_items as t').join('call_log as cl', 'cl.id', 't.call_log_id')
    .join('customers as c', 'c.id', 'cl.customer_id').whereNull('c.deleted_at').whereIn('t.status', openStates)
    .whereRaw("t.payload->'cancel_proposal' IS NOT NULL");
  if (customerScope) query = query.whereIn('cl.customer_id', customerScope);
  const rows = await query.orderBy('t.created_at', 'asc').orderBy('t.id').limit(limit).offset(offset)
    .select('t.id', 't.call_log_id', 't.updated_at', 't.payload', 'cl.customer_id', 'cl.created_at as call_at',
      'c.first_name', 'c.last_name', 'c.phone', ...ADDRESS_COLUMNS.map((field) => `c.${field}`));
  const visitsByCustomer = new Map();
  if (rows.length) {
    const visits = await visitsForCard(conn, [...new Set(rows.map((row) => row.customer_id))], now, { technicianId });
    for (const visit of visits) {
      if (!visitsByCustomer.has(visit.customer_id)) visitsByCustomer.set(visit.customer_id, []);
      visitsByCustomer.get(visit.customer_id).push(visit);
    }
  }
  const todayET = etDateString(now);
  for (const row of rows) formatProposalRow(row, visitsByCustomer, todayET);
  return rows;
}

async function validateCancelProposalBeforeApply(conn, id, { visitId, expectedAt, now }) {
  if (!expectedAt) throw fail('The proposal changed. Refresh before confirming.', 409);
  const card = await conn('triage_items').where({ id }).whereIn('status', openStates).first();
  if (!card?.payload?.cancel_proposal) throw fail('Cancel proposal is no longer open', 404);
  if (card.payload.cancel_apply) throw fail('This cancellation proposal is already being applied or completed. Refresh to check.', 409);
  if (new Date(card.updated_at).getTime() !== new Date(expectedAt).getTime()) {
    throw fail('The proposal changed. Refresh before confirming.', 409);
  }
  const call = await conn('call_log').where({ id: card.call_log_id }).first();
  if (!call?.customer_id || call.processing_token || call.v2_extraction_status !== 'valid'
    || Number(call.processing_generation) !== Number(card.payload.cancel_proposal.call_generation)
    || !qualifiableCancelProposal(call, now)) {
    throw fail('The call changed. Refresh the cancel proposal.', 409);
  }
  const todayET = etDateString(now);
  const upcoming = (await visitsForCard(conn, call.customer_id, now))
    .filter((v) => { const d = dateOnlyString(v.scheduled_date); return Boolean(d && d >= todayET); });
  const selected = upcoming.find((v) => String(v.id) === String(visitId));
  if (!selected) throw fail('Selected visit is no longer an upcoming visit for this customer.', 404);
  const customer = await conn('customers').where({ id: call.customer_id }).first('id', 'first_name', 'last_name', ...ADDRESS_COLUMNS);
  if (selected.property_id && !selected.property) {
    throw fail('The appointment property needs review. Use the schedule editor.', 409);
  }
  const displayAddress = proposalAddress(selected, customer || {});
  if (!displayAddress) {
    throw fail('The appointment address needs review. Use the schedule editor.', 409);
  }
  return { card, call, selected, customer, displayAddress };
}

// Single-flight atomic claim on the cancel proposal card under lockTriageCall
// + call_log FOR UPDATE so two admins cannot concurrently cancel two different
// visits, a customer relink or reprocessing run cannot slip past pre-validation,
// and a crash after cancel_appointment cannot leave the card reusable.
async function claimCancelProposalForApply(conn, { cardId, callId, expectedCustomerId, visitId, actorId, expectedAt, now }) {
  return conn.transaction(async (trx) => {
    await lockTriageCall(trx, callId);
    const liveCall = await trx('call_log').where({ id: callId }).forUpdate().first();
    const liveCard = await trx('triage_items').where({ id: cardId }).whereIn('status', openStates).forUpdate().first();
    if (!liveCard?.payload?.cancel_proposal || liveCard.payload.cancel_apply) {
      throw fail('The proposal is already being applied or changed. Refresh before confirming.', 409);
    }
    if (new Date(liveCard.updated_at).getTime() !== new Date(expectedAt).getTime()) {
      throw fail('The proposal changed. Refresh before confirming.', 409);
    }
    if (!liveCall || String(liveCall.customer_id) !== String(expectedCustomerId)
      || liveCall.processing_token || liveCall.v2_extraction_status !== 'valid'
      || Number(liveCall.processing_generation) !== Number(liveCard.payload.cancel_proposal.call_generation)
      || !qualifiableCancelProposal(liveCall, now)) {
      throw fail('The call changed. Refresh the cancel proposal.', 409);
    }
    const payload = {
      ...liveCard.payload,
      cancel_apply: { visit_id: visitId, actor_id: actorId, started_at: now.toISOString() },
    };
    await trx('triage_items').where({ id: cardId }).update({ payload, assigned_to: actorId, updated_at: now });
    return liveCard;
  });
}

// Reconciles the single-flight claim after cancel_appointment returns an error
// or throws: ONLY releases the claim if the visit row is proven NOT cancelled.
// If the visit actually committed as cancelled (e.g. a post-commit read threw),
// resolves the card instead so staff can never reuse the card on another visit.
async function reconcileFailedCancelClaim(conn, { card, call, visitId, actorId, now }) {
  try {
    const stillUncommitted = await conn.transaction(async (trx) => {
      await lockTriageCall(trx, call.id);
      const visit = await trx('scheduled_services').where({ id: visitId }).forUpdate().first('id', 'status');
      if (!visit || visit.status === 'cancelled') return false;
      const liveCard = await trx('triage_items').where({ id: card.id }).whereIn('status', openStates).forUpdate().first('id', 'payload');
      const claim = liveCard?.payload?.cancel_apply;
      if (!claim || String(claim.visit_id) !== String(visitId) || String(claim.actor_id) !== String(actorId)) return true;
      const payload = { ...liveCard.payload };
      delete payload.cancel_apply;
      await trx('triage_items').where({ id: card.id }).update({ payload, updated_at: new Date() });
      return true;
    });
    if (!stillUncommitted) {
      await resolveAppliedCancelCard(conn, { card, call, visitId, actorId, now }).catch(() => {});
    }
  } catch (_) {
    // Uncertain DB state: keep cancel_apply stamped so the card cannot double-cancel.
  }
}

async function resolveAppliedCancelCard(conn, { card, call, visitId, actorId, now }) {
  await conn.transaction(async (trx) => {
    await lockTriageCall(trx, call.id);
    await trx('triage_items').where({ id: card.id }).whereIn('status', openStates).update({
      status: 'resolved', resolution_source: 'human', assigned_to: actorId,
      resolution_note: 'Cancellation confirmed by staff from call proposal.',
      resolved_at: now, updated_at: now, related_scheduled_service_id: visitId,
    });
    const remaining = await trx('triage_items').where({ call_log_id: call.id }).whereIn('status', openStates).first('id');
    await trx('call_log').where({ id: call.id }).update({ review_status: remaining ? 'open' : 'resolved', updated_at: now });
    await recordAuditEvent({
      actor_type: 'technician', actor_id: actorId, action: 'cancel_proposal_applied',
      resource_type: 'triage_item', resource_id: card.id,
      metadata: { call_log_id: call.id, scheduled_service_id: visitId },
      critical: true, trx,
    });
  });
}

function cancelPreviewDigest({ card, call, visitId, displayAddress, impact }) {
  return digest({
    card_id: card.id,
    updated_at: new Date(card.updated_at).toISOString(),
    generation: call.processing_generation,
    visit_id: visitId,
    display_address: displayAddress || null,
    identity_fingerprint: impact.identity_fingerprint || null,
    legacy_address_fingerprint: impact.legacy_address_fingerprint || null,
    card_rail_fingerprint: impact.card_rail_fingerprint || null,
    customer_notice: impact.customer_notice || 'none',
    technician_notice: impact.technician_notice || 'none',
  });
}

// Snapshots the selected upcoming appointment and verifies bare-visit
// eligibility BEFORE exposing the Confirm cancel button. Returns a 64-hex
// preview_hash that binds the confirmation to this exact visit snapshot,
// displayed address, and customer/technician notification verdicts.
async function previewCancelProposal(conn, id, {
  visitId, actorId = null, expectedAt, now = new Date(), impactLoader = null,
} = {}) {
  const { card, call, selected, customer, displayAddress } = await validateCancelProposalBeforeApply(conn, id, { visitId, expectedAt, now });
  const impactMod = require('./appointment-cancel-impact');
  const loadImpact = impactLoader || impactMod.computeCancelAppointmentImpact;
  const impact = await loadImpact(selected.id, { now, actorId, withEffects: false, notifyCustomer: false, conn });
  if (!impact) throw fail('Appointment not found', 404);
  const refusal = impactMod.cancelWithEffectsRefusal(impact);
  if (refusal) throw Object.assign(fail(refusal.error, 409), { code: refusal.code });
  return {
    preview_hash: cancelPreviewDigest({ card, call, visitId: selected.id, displayAddress, impact }),
    visit_id: selected.id,
    customer_notice: impact.customer_notice || 'none',
    technician_notice: impact.technician_notice || 'none',
    selected: {
      id: selected.id, status: selected.status, scheduled_date: selected.scheduled_date,
      current_window: selected.current_window, service_name: selected.service_name,
      property: selected.property, display_address: displayAddress,
    },
    customer: customer
      ? { id: customer.id, first_name: customer.first_name, last_name: customer.last_name }
      : { id: call.customer_id },
    quote: card.payload.cancel_proposal.quote,
    updated_at: card.updated_at,
  };
}

// Staff-confirmed bare-visit cancellation from a call proposal card.
// Requires the preview_hash from previewCancelProposal, re-verifies live visit,
// address & notice fingerprints, atomically claims the card under lockTriageCall
// + call_log FOR UPDATE, then delegates to `cancel_appointment`.
async function applyCancelProposal(conn, id, {
  actorId, visitId, expectedAt, previewHash, now = new Date(), executeCancel = null, impactLoader = null,
} = {}) {
  if (!previewHash) throw fail('Preview the cancellation before confirming.', 400);
  const { card, call, selected, displayAddress } = await validateCancelProposalBeforeApply(conn, id, { visitId, expectedAt, now });
  const impactMod = require('./appointment-cancel-impact');
  const loadImpact = impactLoader || impactMod.computeCancelAppointmentImpact;
  const impact = await loadImpact(selected.id, { now, actorId, withEffects: false, notifyCustomer: false, conn });
  if (!impact) throw fail('Appointment not found', 404);
  const refusal = impactMod.cancelWithEffectsRefusal(impact);
  if (refusal) throw Object.assign(fail(refusal.error, 409), { code: refusal.code });
  if (cancelPreviewDigest({ card, call, visitId: selected.id, displayAddress, impact }) !== previewHash) {
    throw fail('The appointment changed since you reviewed it. Refresh and preview again.', 409);
  }
  await claimCancelProposalForApply(conn, {
    cardId: card.id, callId: call.id, expectedCustomerId: call.customer_id, visitId: selected.id, actorId, expectedAt, now,
  });
  const cancelFn = executeCancel
    || ((input, ctx) => require('./intelligence-bar/tools').executeTool('cancel_appointment', input, ctx));
  let outcome;
  try {
    outcome = await cancelFn(
      {
        appointment_id: selected.id,
        reason: 'Cancelled per customer phone call (staff confirmed from call proposal)',
        _frozen_cancellation_impact: impact,
      },
      { actorId, technicianId: actorId, techRole: 'admin' },
    );
  } catch (err) {
    await reconcileFailedCancelClaim(conn, { card, call, visitId: selected.id, actorId, now });
    throw err;
  }
  if (outcome?.error) {
    await reconcileFailedCancelClaim(conn, { card, call, visitId: selected.id, actorId, now });
    throw fail(outcome.error, 409);
  }
  await resolveAppliedCancelCard(conn, { card, call, visitId: selected.id, actorId, now });
  return { outcome: 'cancelled', scheduled_service_id: selected.id, proposal_id: card.id };
}

module.exports = {
  proposalAddress, proposalEvidence, customerWindow, stageProposal, listProposals, previewProposal, applyProposal, dismissProposal,
  cancelProposalEvidence, stageCancelProposal, listCancelProposals, previewCancelProposal, applyCancelProposal,
};
