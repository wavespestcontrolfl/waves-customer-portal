// The sweep on a real Postgres: the evidence gate closes a not_confirmed
// card on a booking created AFTER the card, stamps resolution_source='auto',
// and mirrors call_log.review_status — and a booking that PREDATES the card
// (stale provenance) leaves it open. Runs only with DATABASE_URL (CI's
// DB-gated step); fixtures are fictitious (555-01xx, fake SIDs).
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: (_name, fn) => fn() }));

const SID = 'CA' + '7'.repeat(30) + 'e2';
const PHONE = '+15555550188';

maybeDescribe('triage auto-resolve sweep (live Postgres)', () => {
  let db;
  let sweep;
  const ids = { customers: [], calls: [], visits: [], estimates: [], properties: [], emails: [], webhookMessageIds: [] };
  const OLD_ENV = { base: process.env.GATE_TRIAGE_AUTO_RESOLVE, ev: process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE };

  beforeAll(async () => {
    process.env.GATE_TRIAGE_AUTO_RESOLVE = 'true';
    process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE = 'true';
    db = require('../models/db');
    sweep = require('../services/triage-auto-resolve');
    await db('call_log').where({ twilio_call_sid: SID }).del();
  });

  // One customer per case: the association arm is same-customer by design,
  // so a live booking from one case must not bleed into another.
  async function seedCustomer(tag) {
    const [cust] = await db('customers').insert({
      first_name: 'Sweep', last_name: `Fixture ${tag}`, phone: PHONE, email: `sweep-fixture-${tag}@example.invalid`,
      pipeline_stage: 'active_customer', address_line1: '1234 Fixture Ave', zip: '34205',
      created_at: new Date(Date.now() - 30 * 86400000),
    }).returning('id');
    ids.customers.push(cust.id);
    // The sole ACTIVE property the schedule path stamps on new bookings.
    const [prop] = await db('customer_properties').insert({
      customer_id: cust.id, address_line1: '1234 Fixture Ave', zip: '34205', is_primary: true, active: true,
    }).returning('id');
    ids.properties.push(prop.id);
    return { customerId: cust.id, propertyId: prop.id };
  }

  afterAll(async () => {
    if (ids.visits.length) await db('scheduled_services').whereIn('id', ids.visits).del();
    if (ids.estimates.length) await db('estimates').whereIn('id', ids.estimates).del();
    if (ids.webhookMessageIds.length) await db('sendgrid_webhook_events').whereIn('message_id', ids.webhookMessageIds).del();
    if (ids.emails.length) await db('email_messages').whereIn('id', ids.emails).del();
    if (ids.calls.length) await db('first_touch_holds').whereIn('call_log_id', ids.calls).del();
    if (ids.calls.length) await db('triage_items').whereIn('call_log_id', ids.calls).del();
    if (ids.calls.length) await db('call_log').whereIn('id', ids.calls).del();
    if (ids.properties.length) await db('customer_properties').whereIn('id', ids.properties).del();
    if (ids.customers.length) await db('customers').whereIn('id', ids.customers).del();
    if (OLD_ENV.base === undefined) delete process.env.GATE_TRIAGE_AUTO_RESOLVE; else process.env.GATE_TRIAGE_AUTO_RESOLVE = OLD_ENV.base;
    if (OLD_ENV.ev === undefined) delete process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE; else process.env.GATE_TRIAGE_AUTO_RESOLVE_EVIDENCE = OLD_ENV.ev;
    await db.destroy();
  });

  // confirmedHour: the card's snapshot CONFIRMED that ET hour on the
  // requested day; bookingWindowStart / recurringBooking shape the booking.
  async function seedCall(sid, { cardAgeMin, bookingAgeMin, bookingStatus = 'confirmed', bookingDayOffset = 2, categories = ['pest_control'], intent = 'preventative_one_time', confirmedHour = null, bookingWindowStart = null, recurringBooking = false, preferredTimeOfDay = null }) {
    const { customerId, propertyId } = await seedCustomer(sid.slice(-2));
    const callAt = new Date(Date.now() - (cardAgeMin + 5) * 60000);
    const [call] = await db('call_log').insert({
      twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed',
      customer_id: customerId, review_status: 'open', created_at: callAt,
      ai_extraction_enriched: JSON.stringify({ service_request: { primary_service_category: 'pest_control' }, scheduling: { status: 'requested' } }),
    }).returning('id');
    ids.calls.push(call.id);
    const cardAt = new Date(Date.now() - cardAgeMin * 60000);
    const requestedDay = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const [card] = await db('triage_items').insert({
      call_log_id: call.id, category: 'time_ambiguous', severity: 'blocking', reason_code: 'not_confirmed',
      status: 'open', summary: 'fixture', created_at: cardAt, updated_at: cardAt,
      payload: JSON.stringify({ flag: 'not_confirmed', on_file_address: { address_line1: '1234 Fixture Ave', address_line2: null, city: null, zip: '34205' }, scheduling_window: {
        status: confirmedHour ? 'confirmed' : 'requested',
        confirmed_start_at: confirmedHour ? `${requestedDay}T${confirmedHour}:00:00-04:00` : null,
        requested_date_range_start: requestedDay, requested_service_categories: categories, requested_service_intent: intent, preferred_time_of_day: preferredTimeOfDay,
        requested_address: { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 },
      } }),
    }).returning('id');
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId, property_id: propertyId, service_type: 'Quarterly Pest Control', status: bookingStatus,
      scheduled_date: new Date(Date.now() + bookingDayOffset * 86400000).toISOString().slice(0, 10),
      window_start: bookingWindowStart, is_recurring: recurringBooking,
      created_at: new Date(Date.now() - bookingAgeMin * 60000),
    }).returning('id');
    ids.visits.push(visit.id);
    return { callId: call.id, cardId: card.id };
  }

  // quote_promised: a card + an estimate stamped with the call's id
  // (estimator provenance), sent at the given age.
  // estimateOwner 'other': the stamped estimate belongs to a different
  // customer (the shape a relink leaves behind).
  // firstSendAccept: accepted during the first send — admin-estimates
  // finalization keeps accepted_at + lastDeliveredAt with sent_at null.
  // estimateScope: 'ask' prices the card's ask (pest control at the on-file
  // address); 'other_service' / 'other_address' do not (codex r17 P1);
  // 'late_sibling' / 'delivered_sibling' ask for pest + lawn, the stamped
  // estimate prices pest, and a group sibling prices lawn — added after the
  // handoff (never delivered) or published with it (codex r18 P1).
  async function seedQuoteCall(sid, { cardAgeMin, estimateAgeMin, deliveredAgeMin = estimateAgeMin, deliveredStamp = null, estimateOwner = 'call', firstSendAccept = false, estimateScope = 'ask' }) {
    const { customerId } = await seedCustomer(sid.slice(-2));
    const ownerId = estimateOwner === 'other' ? (await seedCustomer(`${sid.slice(-2)}x`)).customerId : customerId;
    const callAt = new Date(Date.now() - (cardAgeMin + 5) * 60000);
    const [call] = await db('call_log').insert({
      twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed',
      customer_id: customerId, review_status: 'open', created_at: callAt,
    }).returning('id');
    ids.calls.push(call.id);
    const cardAt = new Date(Date.now() - cardAgeMin * 60000);
    const [card] = await db('triage_items').insert({
      call_log_id: call.id, category: 'time_ambiguous', severity: 'blocking', reason_code: 'quote_promised',
      status: 'open', summary: 'fixture', created_at: cardAt, updated_at: cardAt,
      payload: JSON.stringify({ flag: 'quote_promised', on_file_address: { address_line1: '1234 Fixture Ave', address_line2: null, city: null, zip: '34205' }, quote_scope: { requested_service_categories: estimateScope.endsWith('_sibling') ? ['pest_control', 'lawn_care'] : ['pest_control'], requested_specific_service: null, requested_service_intent: 'preventative_one_time', requested_address: { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 } } }),
    }).returning('id');
    const groupId = estimateScope.endsWith('_sibling') ? require('crypto').randomUUID() : null;
    // Each sent row carries the scope stamp its send wrote (codex r25 P1).
    const { deliveredEstimateScope } = require('../services/triage-auto-resolve');
    const priced = {
      service_interest: estimateScope === 'other_service' ? 'Lawn Care' : 'Pest Control',
      onetime_total: 150,
      address: estimateScope === 'other_address' ? '99 Elsewhere Rd, 34205' : '1234 Fixture Ave, 34205',
    };
    const [est] = await db('estimates').insert({
      customer_id: ownerId, status: firstSendAccept ? 'accepted' : 'sent',
      ...priced, estimate_group_id: groupId,
      sent_at: firstSendAccept ? null : new Date(Date.now() - estimateAgeMin * 60000),
      accepted_at: firstSendAccept ? new Date(Date.now() - estimateAgeMin * 60000) : null,
      estimate_data: JSON.stringify({
        estimatorEngine: { callLogId: String(call.id) },
        sendSnapshot: { scope: deliveredEstimateScope({ ...priced, estimate_data: {} }) },
        ...(deliveredStamp ? { deliveryState: { lastDeliveredAt: deliveredStamp } } : deliveredAgeMin === null ? {} : { deliveryState: { lastDeliveredAt: new Date(Date.now() - deliveredAgeMin * 60000).toISOString() } }),
      }),
    }).returning('id');
    ids.estimates.push(est.id);
    if (groupId) {
      const late = estimateScope === 'late_sibling';
      const [sib] = await db('estimates').insert({
        customer_id: ownerId, status: late ? 'draft' : 'sent', service_interest: 'Lawn Care', address: '1234 Fixture Ave, 34205',
        onetime_total: 90, estimate_group_id: groupId,
        archived_at: estimateScope === 'archived_sibling' ? new Date() : null,
        created_at: late ? new Date() : new Date(Date.now() - (estimateAgeMin + 30) * 60000),
        estimate_data: JSON.stringify(late ? {} : { groupPublishedByEstimateId: est.id, sendSnapshot: { scope: deliveredEstimateScope({ service_interest: 'Lawn Care', onetime_total: 90, address: '1234 Fixture Ave, 34205', estimate_data: {} }) } }),
      }).returning('id');
      ids.estimates.push(sib.id);
    }
    return { callId: call.id, cardId: card.id };
  }

  // email_unverified: a card carrying its filing-time release target + an
  // engaged message to that address, sent to `recipientId` after the card.
  // denied: the call carries an owner deny stamp on its first-touch hold.
  async function seedEmailCall(sid, { recipientOf, denied = false }) {
    const { customerId } = await seedCustomer(sid.slice(-2));
    const target = `release-${sid.slice(-2).toLowerCase()}@example.invalid`;
    const callAt = new Date(Date.now() - 65 * 60000);
    const [call] = await db('call_log').insert({
      twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed',
      customer_id: customerId, review_status: 'open', created_at: callAt,
    }).returning('id');
    ids.calls.push(call.id);
    if (denied) {
      await db('first_touch_holds').insert({
        call_log_id: call.id, customer_id: customerId, held_email: target, held_drip: true, held_newsletter: false,
        status: 'pending', last_error: 'email_denied_await_correction', created_at: callAt, updated_at: callAt,
      });
    }
    const cardAt = new Date(Date.now() - 60 * 60000);
    const [card] = await db('triage_items').insert({
      call_log_id: call.id, category: 'contact_ambiguous', severity: 'blocking', reason_code: 'email_unverified',
      status: 'open', summary: 'fixture', created_at: cardAt, updated_at: cardAt,
      payload: JSON.stringify({ flag: 'email_unverified', email_release_target: target }),
    }).returning('id');
    const [msg] = await db('email_messages').insert({
      recipient_type: 'customer', recipient_id: String(recipientOf(customerId)), recipient_email_snapshot: target,
      status: 'sent', sent_at: new Date(Date.now() - 10 * 60000), opened_at: new Date(Date.now() - 5 * 60000),
    }).returning('id');
    ids.emails.push(msg.id);
    return { cardId: card.id };
  }

  test('email_unverified resolves on an engaged message sent to THIS customer at the release target — never on another customer\'s message to the same address, nor on a call an owner verdict denied', async () => {
    const mine = await seedEmailCall(SID.replace(/e2$/, 'm1'), { recipientOf: (id) => id });
    const { customerId: stranger } = await seedCustomer('m9');
    const other = await seedEmailCall(SID.replace(/e2$/, 'm2'), { recipientOf: () => stranger });
    const deniedCall = await seedEmailCall(SID.replace(/e2$/, 'm3'), { recipientOf: (id) => id, denied: true });
    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.skipped).toBe(false);
    const closed = await db('triage_items').where({ id: mine.cardId }).first();
    expect(closed.status).toBe('resolved');
    expect(closed.resolution_note).toBe(sweep.RULE_NOTES.email_engaged);
    const open = await db('triage_items').where({ id: other.cardId }).first();
    expect(open.status).toBe('open');
    // The deny stamp is a human ruling on this address; engagement does not
    // overrule it here, and the hold keeps its stamp for the correction path.
    const deniedCard = await db('triage_items').where({ id: deniedCall.cardId }).first();
    expect(deniedCard.status).toBe('open');
    const hold = await db('first_touch_holds').where({ call_log_id: deniedCard.call_log_id }).first();
    expect(hold.last_error).toBe('email_denied_await_correction');
  });

  test('the resolution_source migration backfills the cards the sweep closed before the column existed', async () => {
    const [call] = await db('call_log').insert({
      twilio_call_sid: SID.replace(/e2$/, 'b1'), direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed', review_status: 'open', created_at: new Date(Date.now() - 3600000),
    }).returning('id');
    ids.calls.push(call.id);
    const row = (over) => ({ call_log_id: call.id, category: 'address_review', severity: 'advisory', reason_code: 'address_unverified', summary: 'fixture', status: 'resolved', resolved_at: new Date(), created_at: new Date(), updated_at: new Date(), payload: '{}', resolution_source: null, ...over });
    const [sweptResolve] = await db('triage_items').insert(row({ resolution_note: 'Auto-resolved: customer record now has a service address on file.' })).returning('id');
    const [sweptDismiss] = await db('triage_items').insert(row({ status: 'dismissed', resolution_note: 'Auto-dismissed: spam card aged out.' })).returning('id');
    const [human] = await db('triage_items').insert(row({ resolution_note: 'Verified by phone.' })).returning('id');
    const [stillOpen] = await db('triage_items').insert(row({ status: 'open', resolved_at: null, resolution_note: 'Auto-resolved: stale note on an open card.' })).returning('id');
    await require('../models/migrations/20260903000040_triage_items_resolution_source').up(db);
    const source = async (id) => (await db('triage_items').where({ id }).first()).resolution_source;
    expect(await source(sweptResolve.id)).toBe('auto');
    expect(await source(sweptDismiss.id)).toBe('auto');
    expect(await source(human.id)).toBeNull();
    expect(await source(stillOpen.id)).toBeNull();
  });

  test('quote_promised resolves on a call-stamped estimate DELIVERED after the card — not one sent before it, a suppressed send, or another customer\'s estimate', async () => {
    const fresh = await seedQuoteCall(SID.replace(/e2$/, 'q1'), { cardAgeMin: 60, estimateAgeMin: 10 });
    const stale = await seedQuoteCall(SID.replace(/e2$/, 'q2'), { cardAgeMin: 10, estimateAgeMin: 60 });
    const suppressed = await seedQuoteCall(SID.replace(/e2$/, 'q3'), { cardAgeMin: 60, estimateAgeMin: 10, deliveredAgeMin: null });
    const foreign = await seedQuoteCall(SID.replace(/e2$/, 'q4'), { cardAgeMin: 60, estimateAgeMin: 10, estimateOwner: 'other' });
    const acceptedOnSend = await seedQuoteCall(SID.replace(/e2$/, 'q5'), { cardAgeMin: 60, estimateAgeMin: 10, firstSendAccept: true });
    const otherService = await seedQuoteCall(SID.replace(/e2$/, 'q6'), { cardAgeMin: 60, estimateAgeMin: 10, estimateScope: 'other_service' });
    const otherAddress = await seedQuoteCall(SID.replace(/e2$/, 'q7'), { cardAgeMin: 60, estimateAgeMin: 10, estimateScope: 'other_address' });
    const lateSibling = await seedQuoteCall(SID.replace(/e2$/, 'q8'), { cardAgeMin: 60, estimateAgeMin: 10, estimateScope: 'late_sibling' });
    const deliveredSibling = await seedQuoteCall(SID.replace(/e2$/, 'q9'), { cardAgeMin: 60, estimateAgeMin: 10, estimateScope: 'delivered_sibling' });
    const archivedSibling = await seedQuoteCall(SID.replace(/e2$/, 'qz'), { cardAgeMin: 60, estimateAgeMin: 10, estimateScope: 'archived_sibling' });
    // A hand-edited delivery stamp — free text or an ISO-shaped impossible
    // date — is no witness, and must not abort the batch query that carries
    // every other card's proof (pre-push hook P1, codex r20 P2).
    const malformed = await seedQuoteCall(SID.replace(/e2$/, 'q0'), { cardAgeMin: 60, estimateAgeMin: 10, deliveredStamp: 'yesterday afternoon' });
    const impossible = await seedQuoteCall(SID.replace(/e2$/, 'qa'), { cardAgeMin: 60, estimateAgeMin: 10, deliveredStamp: '2026-99-99T25:00:00Z' });
    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.skipped).toBe(false);
    const closed = await db('triage_items').where({ id: fresh.cardId }).first();
    expect(closed.status).toBe('resolved');
    expect(closed.resolution_source).toBe('auto');
    expect(closed.resolution_note).toBe(sweep.RULE_NOTES.quote_fulfilled);
    // A delivered estimate for another service, or pricing another address,
    // does not keep THIS card's promise (codex r17 P1).
    expect((await db('triage_items').where({ id: otherService.cardId }).first()).status).toBe('open');
    expect((await db('triage_items').where({ id: otherAddress.cardId }).first()).status).toBe('open');
    // A group sibling added AFTER the handoff was never delivered; one
    // published with the anchor was (codex r18 P1).
    expect((await db('triage_items').where({ id: lateSibling.cardId }).first()).status).toBe('open');
    expect((await db('triage_items').where({ id: deliveredSibling.cardId }).first()).status).toBe('resolved');
    // ...an ARCHIVED sibling keeps its anchor pointer but was not in the
    // group the anchor's send carried — no inheritance (codex r24 P1).
    expect((await db('triage_items').where({ id: archivedSibling.cardId }).first()).status).toBe('open');
    expect((await db('triage_items').where({ id: malformed.cardId }).first()).status).toBe('open');
    expect((await db('triage_items').where({ id: impossible.cardId }).first()).status).toBe('open');
    const open = await db('triage_items').where({ id: stale.cardId }).first();
    expect(open.status).toBe('open');
    const suppressedCard = await db('triage_items').where({ id: suppressed.cardId }).first();
    expect(suppressedCard.status).toBe('open');
    // Stamped with this call but owned by another customer (a relink moved
    // the call, not the estimate): not this customer's proof.
    const foreignCard = await db('triage_items').where({ id: foreign.cardId }).first();
    expect(foreignCard.status).toBe('open');
    // Accepted during the first send (sent_at null, accepted_at + delivery
    // state after the card): delivered proof all the same.
    const acceptedCard = await db('triage_items').where({ id: acceptedOnSend.cardId }).first();
    expect(acceptedCard.status).toBe('resolved');
  });

  test('a CONFIRMED call closes only on a booking at the confirmed hour; a recurring-plan ask only on a recurring series; a requested morning only in the morning', async () => {
    const atHour = await seedCall(SID.replace(/e2$/, 'h1'), { cardAgeMin: 60, bookingAgeMin: 10, confirmedHour: '10', bookingWindowStart: '10:00:00' });
    const offHour = await seedCall(SID.replace(/e2$/, 'h2'), { cardAgeMin: 60, bookingAgeMin: 10, confirmedHour: '10', bookingWindowStart: '14:00:00' });
    const noHour = await seedCall(SID.replace(/e2$/, 'h3'), { cardAgeMin: 60, bookingAgeMin: 10, confirmedHour: '10' });
    const planOneTime = await seedCall(SID.replace(/e2$/, 'h4'), { cardAgeMin: 60, bookingAgeMin: 10, intent: 'recurring_membership_inquiry' });
    const planSeries = await seedCall(SID.replace(/e2$/, 'h5'), { cardAgeMin: 60, bookingAgeMin: 10, intent: 'recurring_membership_inquiry', recurringBooking: true });
    // A requested-morning ask: answered by a morning slot, not an afternoon one.
    const morningOk = await seedCall(SID.replace(/e2$/, 'h6'), { cardAgeMin: 60, bookingAgeMin: 10, preferredTimeOfDay: 'morning', bookingWindowStart: '09:00:00' });
    const morningMiss = await seedCall(SID.replace(/e2$/, 'h7'), { cardAgeMin: 60, bookingAgeMin: 10, preferredTimeOfDay: 'morning', bookingWindowStart: '14:00:00' });
    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.skipped).toBe(false);
    const statusOf = async (c) => (await db('triage_items').where({ id: c.cardId }).first('status')).status;
    expect(await statusOf(atHour)).toBe('resolved');
    expect(await statusOf(offHour)).toBe('open');
    expect(await statusOf(noHour)).toBe('open');
    expect(await statusOf(planOneTime)).toBe('open');
    expect(await statusOf(planSeries)).toBe('resolved');
    expect(await statusOf(morningOk)).toBe('resolved');
    expect(await statusOf(morningMiss)).toBe('open');
  });

  // address card on a call that CONFIRMED a slot: booked only by a LIVE
  // source-linked row (codex r26 P1 — a skipped one is not the appointment)
  // that answers the card's snapshotted ask (codex r27 P1 — a reprocess's
  // booking for another service is not the appointment either).
  async function seedConfirmedAddressCall(sid, { bookingStatus, bookingService = 'Quarterly Pest Control' }) {
    const { customerId, propertyId } = await seedCustomer(sid.slice(-2));
    const callAt = new Date(Date.now() - 65 * 60000);
    const [call] = await db('call_log').insert({
      twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed',
      customer_id: customerId, review_status: 'open', created_at: callAt,
      ai_extraction_enriched: JSON.stringify({ service_request: { primary_service_category: 'pest_control' }, scheduling: { status: 'confirmed' } }),
    }).returning('id');
    ids.calls.push(call.id);
    const cardAt = new Date(Date.now() - 60 * 60000);
    const [card] = await db('triage_items').insert({
      call_log_id: call.id, category: 'address_review', severity: 'blocking', reason_code: 'address_unverified',
      status: 'open', summary: 'fixture', created_at: cardAt, updated_at: cardAt,
      payload: JSON.stringify({ flag: 'address_unverified', scheduling_status: 'confirmed', on_file_address: { address_line1: '1234 Fixture Ave', address_line2: null, city: null, zip: '34205' }, scheduling_window: {
        status: 'confirmed', confirmed_start_at: null, requested_date_range_start: null,
        requested_service_categories: ['pest_control'], requested_service_intent: 'preventative_one_time', preferred_time_of_day: null,
        requested_address: { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 },
      } }),
    }).returning('id');
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId, property_id: propertyId, source_call_log_id: call.id, service_type: bookingService, status: bookingStatus,
      scheduled_date: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
      created_at: new Date(Date.now() - 10 * 60000),
    }).returning('id');
    ids.visits.push(visit.id);
    return { callId: call.id, cardId: card.id };
  }

  test('a confirmed call counts as booked only by a LIVE source-linked appointment answering its ask — a skipped one, or one for another service, keeps the address card (codex r26 + r27 P1)', async () => {
    const live = await seedConfirmedAddressCall(SID.replace(/e2$/, 'a1'), { bookingStatus: 'confirmed' });
    const skippedBooking = await seedConfirmedAddressCall(SID.replace(/e2$/, 'a2'), { bookingStatus: 'skipped' });
    const otherService = await seedConfirmedAddressCall(SID.replace(/e2$/, 'a3'), { bookingStatus: 'confirmed', bookingService: 'Lawn Care Program' });
    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.skipped).toBe(false);
    const statusOf = async (c) => (await db('triage_items').where({ id: c.cardId }).first('status')).status;
    expect(await statusOf(live)).toBe('resolved');
    expect(await statusOf(skippedBooking)).toBe('open');
    expect(await statusOf(otherService)).toBe('open');
  });

  test('booking after the card on the requested day resolves it as auto; a pre-card, skipped, or off-day booking leaves it open', async () => {
    const fresh = await seedCall(SID, { cardAgeMin: 60, bookingAgeMin: 10 });
    const stale = await seedCall(SID.replace(/e2$/, 'e3'), { cardAgeMin: 10, bookingAgeMin: 60 });
    const skipped = await seedCall(SID.replace(/e2$/, 'e4'), { cardAgeMin: 60, bookingAgeMin: 10, bookingStatus: 'skipped' });
    const offDay = await seedCall(SID.replace(/e2$/, 'e5'), { cardAgeMin: 60, bookingAgeMin: 10, bookingDayOffset: 5 });
    const partial = await seedCall(SID.replace(/e2$/, 'e6'), { cardAgeMin: 60, bookingAgeMin: 10, categories: ['pest_control', 'lawn_care'] });

    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.skipped).toBe(false);

    const closed = await db('triage_items').where({ id: fresh.cardId }).first();
    expect(closed.status).toBe('resolved');
    expect(closed.resolution_source).toBe('auto');
    expect(closed.resolution_note).toBe(sweep.RULE_NOTES.booking_created);
    const closedCall = await db('call_log').where({ id: fresh.callId }).first('review_status');
    expect(closedCall.review_status).toBe('resolved');

    const open = await db('triage_items').where({ id: stale.cardId }).first();
    expect(open.status).toBe('open');
    expect(open.resolution_source).toBeNull();
    const openCall = await db('call_log').where({ id: stale.callId }).first('review_status');
    expect(openCall.review_status).toBe('open');

    const skippedCard = await db('triage_items').where({ id: skipped.cardId }).first();
    expect(skippedCard.status).toBe('open');
    const offDayCard = await db('triage_items').where({ id: offDay.cardId }).first();
    expect(offDayCard.status).toBe('open');
    // A pest-only booking does not answer a pest + lawn ask.
    const partialCard = await db('triage_items').where({ id: partial.cardId }).first();
    expect(partialCard.status).toBe('open');
  });

  // ── Staff work closes the card (quote_sent_to_customer /
  // staff_booked_after_card / staff_booked_at_account_address) ───────────
  // Only the CALL LINK is waived: the card's own ask must still be answered.
  const NO_ADDRESS = { street_line_1: null, street_line_2: null, city: null, postal_code: null, raw_text: null, additional_properties: 0 };
  const ON_FILE = { address_line1: '1234 Fixture Ave', address_line2: null, city: null, zip: '34205' };
  // A call + customer (one active property) + one open card per entry of
  // `cardAges` (minutes), each on its own call.
  async function seedStaffCall(sid, { reason, cardAges = [60], stage = 'active_customer', extraction = null, categories = ['pest_control'], onFile = ON_FILE }) {
    const { customerId, propertyId } = await seedCustomer(sid.slice(-2));
    if (stage !== 'active_customer') await db('customers').where({ id: customerId }).update({ pipeline_stage: stage });
    const requestedDay = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const ask = { requested_service_categories: categories, requested_specific_service: null, requested_service_intent: 'preventative_one_time', requested_address: NO_ADDRESS };
    const payload = reason === 'quote_promised'
      ? { flag: reason, scheduling_status: 'requested', on_file_address: onFile, quote_scope: ask }
      : { flag: reason, scheduling_status: 'requested', on_file_address: onFile, scheduling_window: { ...ask, status: 'requested', requested_date_range_start: requestedDay, preferred_time_of_day: null } };
    const calls = [];
    for (const [i, age] of cardAges.entries()) {
      const callSid = i === 0 ? sid : `${sid.slice(0, -4)}x${i}${sid.slice(-2)}`;
      const [call] = await db('call_log').insert({
        twilio_call_sid: callSid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
        status: 'completed', duration_seconds: 120, processing_status: 'processed',
        customer_id: customerId, review_status: 'open', created_at: new Date(Date.now() - (age + 5) * 60000),
        ...(extraction ? { ai_extraction_enriched: JSON.stringify(extraction) } : {}),
      }).returning('id');
      ids.calls.push(call.id);
      const cardAt = new Date(Date.now() - age * 60000);
      const [card] = await db('triage_items').insert({
        call_log_id: call.id, category: 'time_ambiguous', severity: 'blocking', reason_code: reason,
        status: 'open', summary: 'fixture', created_at: cardAt, updated_at: cardAt, payload: JSON.stringify(payload),
      }).returning('id');
      calls.push({ callId: call.id, cardId: card.id });
    }
    return { customerId, propertyId, calls };
  }
  const cardRow = async (cardId) => db('triage_items').where({ id: cardId }).first();
  // A hand-made estimate (no call stamp) whose send stamped its scope.
  async function seedHandEstimate(customerId, { sentAgeMin, status = 'sent', deliveredAgeMin = sentAgeMin, service = 'Pest Control', address = '1234 Fixture Ave, 34205', priceLockedBy = null }) {
    const { deliveredEstimateScope } = require('../services/triage-auto-resolve');
    const priced = { service_interest: service, onetime_total: 120, address };
    const [est] = await db('estimates').insert({
      customer_id: customerId, status, source: 'manual', ...priced, price_locked_by: priceLockedBy,
      sent_at: new Date(Date.now() - sentAgeMin * 60000),
      estimate_data: JSON.stringify({
        sendSnapshot: { scope: deliveredEstimateScope({ ...priced, estimate_data: {} }) },
        ...(deliveredAgeMin === null ? {} : { deliveryState: { lastDeliveredAt: new Date(Date.now() - deliveredAgeMin * 60000).toISOString() } }),
      }),
    }).returning('id');
    ids.estimates.push(est.id);
  }
  async function seedHandVisit(customerId, { ageMin, propertyId = null, service = 'Quarterly Pest Control', address = null, status = 'confirmed', recurring = false }) {
    const [visit] = await db('scheduled_services').insert({
      customer_id: customerId, property_id: propertyId, service_type: service, status, is_recurring: recurring,
      scheduled_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      created_at: new Date(Date.now() - ageMin * 60000),
      ...(address || {}),
    }).returning('id');
    ids.visits.push(visit.id);
  }

  test('quote_promised closes on a hand-made estimate delivered to the call\'s customer after the card that COVERS its ask — including multi-card chases, within 14 days, a real post-card witness', async () => {
    const sent = await seedStaffCall(SID.replace(/e2$/, 's1'), { reason: 'quote_promised' });
    await seedHandEstimate(sent.customerId, { sentAgeMin: 10 });
    const before = await seedStaffCall(SID.replace(/e2$/, 's2'), { reason: 'quote_promised', cardAges: [10] });
    await seedHandEstimate(before.customerId, { sentAgeMin: 60 });
    // Two open same-scope quote chase cards for one customer: one covering estimate answers both.
    const two = await seedStaffCall(SID.replace(/e2$/, 's3'), { reason: 'quote_promised', cardAges: [120, 60] });
    await seedHandEstimate(two.customerId, { sentAgeMin: 10 });
    const late = await seedStaffCall(SID.replace(/e2$/, 's4'), { reason: 'quote_promised', cardAges: [30 * 24 * 60] });
    await seedHandEstimate(late.customerId, { sentAgeMin: 10 * 24 * 60 });
    // Touched since filing, so the quiet_aged clock (7 quiet days) stays out of this staff-work case.
    await db('triage_items').where({ id: late.calls[0].cardId }).update({ updated_at: new Date() });
    // A suppressed send stamps sent_at but no delivery.
    const suppressed = await seedStaffCall(SID.replace(/e2$/, 's5'), { reason: 'quote_promised' });
    await seedHandEstimate(suppressed.customerId, { sentAgeMin: 10, deliveredAgeMin: null });
    // Accepted by the customer after the card counts; a manual accept does not.
    const accepted = await seedStaffCall(SID.replace(/e2$/, 's6'), { reason: 'quote_promised' });
    await seedHandEstimate(accepted.customerId, { sentAgeMin: 10, status: 'accepted', deliveredAgeMin: null });
    await db('estimates').where({ customer_id: accepted.customerId }).update({ accepted_at: new Date(Date.now() - 5 * 60000) });
    const manual = await seedStaffCall(SID.replace(/e2$/, 's7'), { reason: 'quote_promised' });
    await seedHandEstimate(manual.customerId, { sentAgeMin: 10, status: 'accepted', deliveredAgeMin: null, priceLockedBy: 'manual_accept' });
    await db('estimates').where({ customer_id: manual.customerId }).update({ accepted_at: new Date(Date.now() - 5 * 60000) });
    // Viewed before the card, resent after it with the send suppressed: the
    // current status is stale, nothing reached the customer after the card.
    const staleViewed = await seedStaffCall(SID.replace(/e2$/, 's8'), { reason: 'quote_promised', cardAges: [30] });
    await seedHandEstimate(staleViewed.customerId, { sentAgeMin: 5, status: 'viewed', deliveredAgeMin: 60 });
    // Scope: another service, another address.
    const otherService = await seedStaffCall(SID.replace(/e2$/, 's9'), { reason: 'quote_promised' });
    await seedHandEstimate(otherService.customerId, { sentAgeMin: 10, service: 'Lawn Care' });
    const otherAddress = await seedStaffCall(SID.replace(/e2$/, 'sa'), { reason: 'quote_promised' });
    await seedHandEstimate(otherAddress.customerId, { sentAgeMin: 10, address: '99 Elsewhere Rd, 34205' });
    await sweep.runTriageAutoResolve({ now: new Date() });
    const sentRow = await cardRow(sent.calls[0].cardId);
    expect(sentRow.status).toBe('resolved');
    expect(sentRow.resolution_rule).toBe('quote_sent_to_customer');
    expect((await cardRow(accepted.calls[0].cardId)).resolution_rule).toBe('quote_sent_to_customer');
    for (const c of [before, late, suppressed, manual, staleViewed, otherService, otherAddress]) expect((await cardRow(c.calls[0].cardId)).status).toBe('open');
    for (const c of two.calls) {
      const r = await cardRow(c.cardId);
      expect(r.status).toBe('resolved');
      expect(r.resolution_rule).toBe('quote_sent_to_customer');
    }
  });

  test('quote_promised closes on CC estimate emails (with Florida highway synonyms) across matching chase cards, while keeping different-service, directional-mismatch, in_progress-held, and fuzzy-typo cards open', async () => {
    const { deliveredEstimateScope } = require('../services/triage-auto-resolve');
    const now = Date.now();
    // 1. Different-service multi-card customer: only the covered service closes.
    const mixed = await seedStaffCall(SID.replace(/e2$/, 'c1'), { reason: 'quote_promised', cardAges: [120, 60] });
    await db('triage_items').where({ id: mixed.calls[1].cardId }).update({
      payload: JSON.stringify({
        flag: 'quote_promised',
        scheduling_status: 'requested',
        on_file_address: ON_FILE,
        quote_scope: {
          requested_service_categories: ['lawn_care'],
          requested_specific_service: null,
          requested_service_intent: 'preventative_one_time',
          requested_address: NO_ADDRESS,
        },
      }),
    });
    await seedHandEstimate(mixed.customerId, { sentAgeMin: 10, service: 'Pest Control' });

    // 2. Human-claimed (in_progress) sibling holds back the customer's open quote card.
    const claimed = await seedStaffCall(SID.replace(/e2$/, 'c2'), { reason: 'quote_promised', cardAges: [120, 60] });
    await db('triage_items').where({ id: claimed.calls[0].cardId }).update({ status: 'in_progress' });
    await seedHandEstimate(claimed.customerId, { sentAgeMin: 10, service: 'Pest Control' });

    // 3. CC'd lead-owned estimate (customer_id NULL) with "10106 SR 64 E, Bradenton, FL"
    //    closes "10106 Florida 64 East" chase cards, but leaves a directional mismatch ("10106 North State Route 64") open.
    const ccCase = await seedStaffCall(SID.replace(/e2$/, 'c3'), {
      reason: 'quote_promised',
      cardAges: [180, 120, 60],
      onFile: { address_line1: '10106 Florida 64 East', address_line2: null, city: 'Bradenton', zip: '34212' },
    });
    const ccEmail = 'buyer-m3@corp-fixture.invalid';
    await db('customers').where({ id: ccCase.customerId }).update({ email: ccEmail });
    await db('triage_items').where({ id: ccCase.calls[2].cardId }).update({
      payload: JSON.stringify({
        flag: 'quote_promised',
        scheduling_status: 'requested',
        on_file_address: { address_line1: '10106 Florida 64 East', address_line2: null, city: 'Bradenton', zip: '34212' },
        quote_scope: {
          requested_service_categories: ['pest_control'],
          requested_specific_service: null,
          requested_service_intent: 'preventative_one_time',
          requested_address: { street_line_1: '10106 North State Route 64', street_line_2: null, city: 'Bradenton', postal_code: '34212', raw_text: '10106 North State Route 64, Bradenton, FL 34212', additional_properties: 0 },
        },
      }),
    });
    const ccSentAt = new Date(now - 10 * 60000);
    const ccEstRow = { service_interest: 'Pest Control', onetime_total: 2596, address: '10106 SR 64 E, Bradenton, FL' };
    const ccScope = deliveredEstimateScope({ ...ccEstRow, estimate_data: {} });
    const [ccEst] = await db('estimates').insert({
      customer_id: null,
      status: 'sent',
      source: 'manual',
      ...ccEstRow,
      sent_at: ccSentAt,
      estimate_data: JSON.stringify({
        sendSnapshot: { scope: ccScope, scopeHistory: [{ deliveredAt: ccSentAt.toISOString(), scope: ccScope }] },
        deliveryState: { lastDeliveredAt: ccSentAt.toISOString() },
      }),
    }).returning('id');
    ids.estimates.push(ccEst.id);
    const ccProviderId = `sg-cc-m3-${now}`;
    ids.webhookMessageIds.push(ccProviderId);
    const [ccEmailMsg] = await db('email_messages').insert({
      template_key: 'estimate.delivery',
      estimate_id: ccEst.id,
      status: 'delivered',
      provider_message_id: ccProviderId,
      recipient_email_snapshot: 'colleague-m3@corp-fixture.invalid',
      cc_email_snapshot: JSON.stringify([ccEmail]),
      sent_at: ccSentAt,
      delivered_at: ccSentAt,
    }).returning('id');
    ids.emails.push(ccEmailMsg.id);
    await db('sendgrid_webhook_events').insert({
      event_id: `ev-cc-m3-${now}`,
      message_id: ccProviderId,
      email: ccEmail,
      event_type: 'delivered',
      occurred_at: ccSentAt,
    });

    // 4. Fuzzy 1-char typo CC email (hintOnly) must NOT auto-close quote_promised.
    const fuzzy = await seedStaffCall(SID.replace(/e2$/, 'c4'), {
      reason: 'quote_promised',
      cardAges: [90],
      onFile: { address_line1: '10106 Florida 64 East', address_line2: null, city: 'Bradenton', zip: '34212' },
    });
    await db('customers').where({ id: fuzzy.customerId }).update({ email: 'alecm@corp-fuzzy.invalid' });
    const fuzzyProviderId = `sg-cc-m4-${now}`;
    ids.webhookMessageIds.push(fuzzyProviderId);
    const [fuzzyMsg] = await db('email_messages').insert({
      template_key: 'estimate.delivery',
      estimate_id: ccEst.id,
      status: 'delivered',
      provider_message_id: fuzzyProviderId,
      recipient_email_snapshot: 'colleague-m4@corp-fuzzy.invalid',
      cc_email_snapshot: JSON.stringify(['alecn@corp-fuzzy.invalid']),
      sent_at: ccSentAt,
      delivered_at: ccSentAt,
    }).returning('id');
    ids.emails.push(fuzzyMsg.id);
    await db('sendgrid_webhook_events').insert({
      event_id: `ev-cc-m4-${now}`,
      message_id: fuzzyProviderId,
      email: 'alecn@corp-fuzzy.invalid',
      event_type: 'delivered',
      occurred_at: ccSentAt,
    });

    // 5. Grouped CC estimate (anchor + sibling published in the same handoff) closes a multi-service ask.
    const grouped = await seedStaffCall(SID.replace(/e2$/, 'c5'), {
      reason: 'quote_promised',
      cardAges: [90],
      categories: ['pest_control', 'lawn_care'],
      onFile: { address_line1: '10106 Florida 64 East', address_line2: null, city: 'Bradenton', zip: '34212' },
    });
    const grpEmail = 'buyer-c5@corp-group.invalid';
    await db('customers').where({ id: grouped.customerId }).update({ email: grpEmail });
    const groupId = require('crypto').randomUUID();
    const grpSentAt = new Date(now - 10 * 60000);
    const pestRow = { service_interest: 'Pest Control', onetime_total: 400, address: '10106 SR 64 E, Bradenton, FL' };
    const lawnRow = { service_interest: 'Lawn Care', onetime_total: 600, address: '10106 SR 64 E, Bradenton, FL' };
    const pestScope = deliveredEstimateScope({ ...pestRow, estimate_data: {} });
    const lawnScope = deliveredEstimateScope({ ...lawnRow, estimate_data: {} });
    const grpCreatedAt = new Date(now - 20 * 60000);
    const [grpAnchor] = await db('estimates').insert({
      customer_id: null, estimate_group_id: groupId, status: 'sent', source: 'manual', ...pestRow, created_at: grpCreatedAt, sent_at: grpSentAt,
      estimate_data: JSON.stringify({
        sendSnapshot: { scope: pestScope, scopeHistory: [{ deliveredAt: grpSentAt.toISOString(), scope: pestScope }] },
        deliveryState: { lastDeliveredAt: grpSentAt.toISOString() },
      }),
    }).returning('id');
    const [grpSibling] = await db('estimates').insert({
      customer_id: null, estimate_group_id: groupId, status: 'sent', source: 'manual', ...lawnRow, created_at: grpCreatedAt, sent_at: grpSentAt,
      estimate_data: JSON.stringify({
        sendSnapshot: { scope: lawnScope, scopeHistory: [{ deliveredAt: grpSentAt.toISOString(), scope: lawnScope }] },
        deliveryState: { lastDeliveredAt: grpSentAt.toISOString() },
      }),
    }).returning('id');
    ids.estimates.push(grpAnchor.id, grpSibling.id);
    const grpProviderId = `sg-cc-c5-${now}`;
    ids.webhookMessageIds.push(grpProviderId);
    const [grpMsg] = await db('email_messages').insert({
      template_key: 'estimate.delivery', estimate_id: grpAnchor.id, status: 'delivered', provider_message_id: grpProviderId,
      recipient_email_snapshot: 'colleague-c5@corp-group.invalid', cc_email_snapshot: JSON.stringify([grpEmail]),
      sent_at: grpSentAt, delivered_at: grpSentAt,
    }).returning('id');
    ids.emails.push(grpMsg.id);
    await db('sendgrid_webhook_events').insert({
      event_id: `ev-cc-c5-${now}`, message_id: grpProviderId, email: grpEmail, event_type: 'delivered', occurred_at: grpSentAt,
    });

    // 6. Unowned CC estimate to a mailbox shared via another customer's service_contact_email stays open.
    const sharedContact = await seedStaffCall(SID.replace(/e2$/, 'c6'), {
      reason: 'quote_promised',
      cardAges: [90],
      onFile: { address_line1: '10106 Florida 64 East', address_line2: null, city: 'Bradenton', zip: '34212' },
    });
    const sharedCcEmail = 'shared-cc-c6@corp-shared.invalid';
    await db('customers').where({ id: sharedContact.customerId }).update({ email: sharedCcEmail });
    const [otherHolder] = await db('customers').insert({
      first_name: 'Other', last_name: 'Holder', phone: '+15555550199',
      email: 'other-holder-c6@corp-shared.invalid', service_contact_email: `Contact <${sharedCcEmail}>`,
      pipeline_stage: 'active_customer', created_at: new Date(now - 30 * 86400000),
    }).returning('id');
    ids.customers.push(otherHolder.id);
    const sharedProviderId = `sg-cc-c6-${now}`;
    ids.webhookMessageIds.push(sharedProviderId);
    const [sharedMsg] = await db('email_messages').insert({
      template_key: 'estimate.delivery', estimate_id: ccEst.id, status: 'delivered', provider_message_id: sharedProviderId,
      recipient_email_snapshot: 'colleague-c6@corp-shared.invalid', cc_email_snapshot: JSON.stringify([sharedCcEmail]),
      sent_at: ccSentAt, delivered_at: ccSentAt,
    }).returning('id');
    ids.emails.push(sharedMsg.id);
    await db('sendgrid_webhook_events').insert({
      event_id: `ev-cc-c6-${now}`, message_id: sharedProviderId, email: sharedCcEmail, event_type: 'delivered', occurred_at: ccSentAt,
    });

    await sweep.runTriageAutoResolve({ now: new Date() });

    expect((await cardRow(mixed.calls[0].cardId)).resolution_rule).toBe('quote_sent_to_customer');
    expect((await cardRow(mixed.calls[1].cardId)).status).toBe('open');
    expect((await cardRow(claimed.calls[1].cardId)).status).toBe('open');
    expect((await cardRow(ccCase.calls[0].cardId)).resolution_rule).toBe('quote_sent_to_customer');
    expect((await cardRow(ccCase.calls[1].cardId)).resolution_rule).toBe('quote_sent_to_customer');
    expect((await cardRow(ccCase.calls[2].cardId)).status).toBe('open');
    expect((await cardRow(fuzzy.calls[0].cardId)).status).toBe('open');
    expect((await cardRow(grouped.calls[0].cardId)).resolution_rule).toBe('quote_sent_to_customer');
    expect((await cardRow(sharedContact.calls[0].cardId)).status).toBe('open');
  });

  test('not_confirmed closes on a hand-made booking that ANSWERS the card\'s ask — not another service or cadence, not two cards, not another call\'s or a cancelled booking', async () => {
    const booked = await seedStaffCall(SID.replace(/e2$/, 'n1'), { reason: 'not_confirmed' });
    await seedHandVisit(booked.customerId, { ageMin: 10 });
    const two = await seedStaffCall(SID.replace(/e2$/, 'n2'), { reason: 'not_confirmed', cardAges: [120, 60] });
    await seedHandVisit(two.customerId, { ageMin: 10 });
    const cancelled = await seedStaffCall(SID.replace(/e2$/, 'n3'), { reason: 'not_confirmed' });
    await seedHandVisit(cancelled.customerId, { ageMin: 10, status: 'cancelled' });
    const before = await seedStaffCall(SID.replace(/e2$/, 'n4'), { reason: 'not_confirmed', cardAges: [10] });
    await seedHandVisit(before.customerId, { ageMin: 60 });
    const otherService = await seedStaffCall(SID.replace(/e2$/, 'n5'), { reason: 'not_confirmed' });
    await seedHandVisit(otherService.customerId, { ageMin: 10, service: 'WDO Inspection Service' });
    const partial = await seedStaffCall(SID.replace(/e2$/, 'n6'), { reason: 'not_confirmed', categories: ['pest_control', 'lawn_care'] });
    await seedHandVisit(partial.customerId, { ageMin: 10 });
    await sweep.runTriageAutoResolve({ now: new Date() });
    const bookedRow = await cardRow(booked.calls[0].cardId);
    expect(bookedRow.status).toBe('resolved');
    expect(bookedRow.resolution_rule).toBe('staff_booked_after_card');
    for (const c of two.calls) expect((await cardRow(c.cardId)).status).toBe('open');
    for (const c of [cancelled, before, otherService, partial]) expect((await cardRow(c.calls[0].cardId)).status).toBe('open');
  });

  test('address cards close on a booking staff made at the property the card was FILED against — not one stamped elsewhere, a re-unitted property, or a two-property account', async () => {
    const empty = { property: { service_address: { raw_text: null, street_line_1: null, city: null, postal_code: null } } };
    const opts = { reason: 'missing_service_address', stage: 'new_lead', extraction: empty };
    const ok = await seedStaffCall(SID.replace(/e2$/, 'd1'), opts);
    await seedHandVisit(ok.customerId, { ageMin: 10 });
    const atProperty = await seedStaffCall(SID.replace(/e2$/, 'd2'), opts);
    await seedHandVisit(atProperty.customerId, { ageMin: 10, propertyId: atProperty.propertyId });
    const elsewhere = await seedStaffCall(SID.replace(/e2$/, 'd3'), opts);
    await seedHandVisit(elsewhere.customerId, { ageMin: 10, address: { service_address_line1: '99 Elsewhere Rd', service_address_zip: '34205' } });
    const multi = await seedStaffCall(SID.replace(/e2$/, 'd4'), opts);
    const [second] = await db('customer_properties').insert({ customer_id: multi.customerId, address_line1: '5 Second St', zip: '34205', active: true }).returning('id');
    ids.properties.push(second.id);
    await seedHandVisit(multi.customerId, { ageMin: 10 });
    // Filed against another unit / another ZIP / no snapshot: the sole property is not that premise.
    const otherUnit = await seedStaffCall(SID.replace(/e2$/, 'd5'), { ...opts, onFile: { ...ON_FILE, address_line2: 'Unit 2' } });
    await seedHandVisit(otherUnit.customerId, { ageMin: 10 });
    const otherZip = await seedStaffCall(SID.replace(/e2$/, 'd6'), { ...opts, onFile: { ...ON_FILE, zip: '34211' } });
    await seedHandVisit(otherZip.customerId, { ageMin: 10 });
    const noSnapshot = await seedStaffCall(SID.replace(/e2$/, 'd7'), { ...opts, onFile: null });
    await seedHandVisit(noSnapshot.customerId, { ageMin: 10 });
    // A stamp on the same street in another ZIP loses even with property_id pointing at the property.
    const conflictingStamp = await seedStaffCall(SID.replace(/e2$/, 'd8'), opts);
    await seedHandVisit(conflictingStamp.customerId, { ageMin: 10, propertyId: conflictingStamp.propertyId, address: { service_address_line1: '1234 Fixture Ave', service_address_zip: '34211' } });
    await sweep.runTriageAutoResolve({ now: new Date() });
    const okRow = await cardRow(ok.calls[0].cardId);
    expect(okRow.status).toBe('resolved');
    expect(okRow.resolution_rule).toBe('staff_booked_at_account_address');
    expect((await cardRow(atProperty.calls[0].cardId)).status).toBe('resolved');
    for (const c of [elsewhere, multi, otherUnit, otherZip, noSnapshot, conflictingStamp]) expect((await cardRow(c.calls[0].cardId)).status).toBe('open');
  });
  // ── quiet_aged (owner 2026-11-09) ──────────────────────────────────────────
  // seedQuietCard: one card on its own call. ageDays / updatedAgeDays set the
  // two clocks; `dismissedAs` seeds a card already dismissed by a rule.
  async function seedQuietCard(reason, { ageDays = 8, updatedAgeDays = ageDays, status = 'open', severity = 'advisory', dismissedAs = null } = {}) {
    const { customerId } = await seedCustomer(`qa${ids.calls.length}`);
    const sid = 'CA' + '8'.repeat(28) + String(ids.calls.length).padStart(4, '0');
    const [call] = await db('call_log').insert({
      twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+15555550100',
      status: 'completed', duration_seconds: 120, processing_status: 'processed',
      customer_id: customerId, review_status: dismissedAs ? 'dismissed' : 'open', created_at: new Date(Date.now() - (ageDays + 1) * 86400000),
    }).returning('id');
    ids.calls.push(call.id);
    const [card] = await db('triage_items').insert({
      call_log_id: call.id, category: 'time_ambiguous', severity, reason_code: reason, status: dismissedAs ? 'dismissed' : status,
      summary: 'fixture', payload: JSON.stringify({ flag: reason }),
      created_at: new Date(Date.now() - ageDays * 86400000), updated_at: new Date(Date.now() - updatedAgeDays * 86400000),
      ...(dismissedAs ? { resolution_source: dismissedAs.source || 'auto', resolution_rule: dismissedAs.rule, resolution_note: 'fixture', resolved_at: dismissedAs.at || new Date() } : {}),
    }).returning('id');
    return { callId: call.id, cardId: card.id };
  }

  test('quiet_aged: a listed card quiet for 7 days is dismissed (blocking too), review_status follows; everything else stays open', async () => {
    const blocking = await seedQuietCard('rental_or_tenant_occupied', { severity: 'blocking' });
    const advisory = await seedQuietCard('customer_email_missing');
    const sixDays = await seedQuietCard('rental_or_tenant_occupied', { ageDays: 6 });
    const claimed = await seedQuietCard('rental_or_tenant_occupied', { status: 'in_progress' });
    const touched = await seedQuietCard('rental_or_tenant_occupied', { ageDays: 20, updatedAgeDays: 1 });
    const stateful = [
      await seedQuietCard('name_email_mismatch', { ageDays: 40 }),
      await seedQuietCard('quote_promised', { ageDays: 40 }),
      await seedQuietCard('not_confirmed', { ageDays: 40 }),
      await seedQuietCard('email_unverified', { ageDays: 40 }),
      await seedQuietCard('reschedule_or_cancel', { ageDays: 40, severity: 'blocking' }),
      await seedQuietCard('missing_unit_number', { ageDays: 40 }),
    ];
    const result = await sweep.runTriageAutoResolve({ now: new Date() });
    expect(result.counts.quiet_aged).toBeGreaterThanOrEqual(2);
    for (const c of [blocking, advisory]) {
      const row = await cardRow(c.cardId);
      expect(row.status).toBe('dismissed');
      expect(row.resolution_source).toBe('auto');
      expect(row.resolution_rule).toBe('quiet_aged');
      expect(row.resolution_note).toBe(sweep.RULE_NOTES.quiet_aged);
      expect((await db('call_log').where({ id: c.callId }).first('review_status')).review_status).toBe('dismissed');
    }
    for (const c of [sixDays, claimed, touched, ...stateful]) expect((await cardRow(c.cardId)).status).not.toBe('dismissed');
    expect((await cardRow(claimed.cardId)).status).toBe('in_progress');
  });

  test('quiet_aged: an evidence rule that applies to the same card wins', async () => {
    const booked = await seedCall(SID.replace(/e2$/, 'qw'), { cardAgeMin: 9 * 24 * 60, bookingAgeMin: 10 });
    await db('triage_items').where({ id: booked.cardId }).update({ updated_at: new Date(Date.now() - 9 * 86400000) });
    await sweep.runTriageAutoResolve({ now: new Date() });
    const row = await cardRow(booked.cardId);
    expect(row.status).toBe('resolved');
    expect(row.resolution_rule).toBe('booking_created');
  });

  test('quiet_aged dry run: planQuietAged counts by code and severity and writes nothing', async () => {
    const card = await seedQuietCard('rental_or_tenant_occupied', { severity: 'blocking' });
    const before = await db('triage_items').where({ id: card.cardId }).first();
    const plan = await sweep.planQuietAged({ now: new Date() });
    expect(plan.total).toBeGreaterThanOrEqual(1);
    expect(plan.byReason.rental_or_tenant_occupied.bySeverity.blocking).toBeGreaterThanOrEqual(1);
    expect(plan.wouldApplyNextRun).toBeLessThanOrEqual(sweep.MAX_TRANSITIONS_PER_RUN);
    const after = await db('triage_items').where({ id: card.cardId }).first();
    expect(after.status).toBe('open');
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
  });

  test('reopenQuietAged: dry run writes nothing; apply reopens only the quiet_aged cards, clears the fields and re-syncs review_status', async () => {
    const since = new Date(Date.now() - 60 * 1000);
    const swept = await seedQuietCard('not_confirmed', { dismissedAs: { rule: 'quiet_aged' } });
    const byHuman = await seedQuietCard('not_confirmed', { dismissedAs: { rule: null, source: 'human' } });
    const otherRule = await seedQuietCard('voicemail', { dismissedAs: { rule: 'advisory_aged' } });
    const older = await seedQuietCard('not_confirmed', { dismissedAs: { rule: 'quiet_aged', at: new Date(Date.now() - 3600 * 1000) } });
    const withTwin = await seedQuietCard('customer_email_missing', { dismissedAs: { rule: 'quiet_aged' } });
    await db('triage_items').insert({
      call_log_id: withTwin.callId, category: 'time_ambiguous', severity: 'advisory', reason_code: 'customer_email_missing',
      status: 'open', summary: 'fixture', payload: '{}',
    });
    const dry = await sweep.reopenQuietAged({ since });
    expect(dry.reopened).toBe(0);
    expect(dry.reopenable).toBeGreaterThanOrEqual(1);
    expect(dry.skippedSuperseded).toBeGreaterThanOrEqual(1);
    expect((await cardRow(swept.cardId)).status).toBe('dismissed');

    const applied = await sweep.reopenQuietAged({ since, apply: true });
    expect(applied.reopened).toBeGreaterThanOrEqual(1);
    const row = await cardRow(swept.cardId);
    expect(row.status).toBe('open');
    expect(row.resolution_rule).toBeNull();
    expect(row.resolution_source).toBeNull();
    expect(row.resolution_note).toBeNull();
    expect(row.resolved_at).toBeNull();
    expect((await db('call_log').where({ id: swept.callId }).first('review_status')).review_status).toBe('open');
    for (const c of [byHuman, otherRule, older, withTwin]) expect((await cardRow(c.cardId)).status).toBe('dismissed');
    // A second apply finds nothing left to reopen for that card.
    const again = await sweep.reopenQuietAged({ since, apply: true });
    expect((await cardRow(swept.cardId)).status).toBe('open');
    expect(again.reopened).toBe(0);
  });

  test('reopenQuietAged: a newer settled card of the same reason supersedes the dismissal; an older settled card does not', async () => {
    const since = new Date(Date.now() - 60 * 1000);
    const handled = await seedQuietCard('second_service_address', { dismissedAs: { rule: 'quiet_aged' } });
    const resolvedTwin = { call_log_id: handled.callId, category: 'time_ambiguous', severity: 'advisory', reason_code: 'second_service_address', summary: 'fixture', payload: '{}' };
    await db('triage_items').insert({ ...resolvedTwin, status: 'resolved', resolution_source: 'human', resolved_at: new Date(), created_at: new Date() });
    const prior = await seedQuietCard('second_service_address', { dismissedAs: { rule: 'quiet_aged' } });
    await db('triage_items').insert({ ...resolvedTwin, call_log_id: prior.callId, status: 'resolved', resolution_source: 'human', resolved_at: new Date(Date.now() - 20 * 86400000), created_at: new Date(Date.now() - 30 * 86400000) });
    const dry = await sweep.reopenQuietAged({ since });
    expect(dry.skippedSuperseded).toBeGreaterThanOrEqual(1);
    await sweep.reopenQuietAged({ since, apply: true });
    expect((await cardRow(handled.cardId)).status).toBe('dismissed');
    expect((await db('call_log').where({ id: handled.callId }).first('review_status')).review_status).toBe('dismissed');
    expect((await cardRow(prior.cardId)).status).toBe('open');
  });

  test('reopenQuietAged: a card of another call that turns eligible after the first read is not touched by that run', async () => {
    const since = new Date(Date.now() - 60 * 1000);
    const first = await seedQuietCard('not_confirmed', { dismissedAs: { rule: 'quiet_aged' } });
    let late = null;
    // Seeds the late card after the first (unlocked) plan read, before the locked re-plan.
    const racing = (...a) => db(...a);
    racing.transaction = async (fn) => {
      late = await seedQuietCard('customer_email_missing', { dismissedAs: { rule: 'quiet_aged' } });
      return db.transaction(fn);
    };
    const run = await sweep.reopenQuietAged({ since, apply: true, conn: racing });
    expect(run.reopened).toBeGreaterThanOrEqual(1);
    expect((await cardRow(first.cardId)).status).toBe('open');
    expect((await cardRow(late.cardId)).status).toBe('dismissed');
    expect((await db('call_log').where({ id: late.callId }).first('review_status')).review_status).toBe('dismissed');
    // The next run plans and locks it.
    await sweep.reopenQuietAged({ since, apply: true });
    expect((await cardRow(late.cardId)).status).toBe('open');
    expect((await db('call_log').where({ id: late.callId }).first('review_status')).review_status).toBe('open');
  });

  test('promise_settled: a quote or visit card closes once its own promise is settled in Promises, and only then', async () => {
    const cardWith = async (n, reason, promises) => {
      const { customerId } = await seedCustomer(`p${n}`);
      const at = new Date(Date.now() - 60 * 60000);
      const [call] = await db('call_log').insert({
        twilio_call_sid: `CA${'8'.repeat(28)}p${n}`, direction: 'inbound', from_phone: PHONE, customer_id: customerId,
        status: 'completed', processing_status: 'processed', review_status: 'open', created_at: at,
      }).returning('id');
      ids.calls.push(call.id);
      const [card] = await db('triage_items').insert({
        call_log_id: call.id, category: 'other', severity: 'advisory', reason_code: reason, status: 'open', summary: 'fixture', payload: '{}', created_at: at, updated_at: at,
      }).returning('id');
      for (const [i, p] of promises.entries()) {
        await db('call_commitments').insert({ call_log_id: call.id, party: 'waves', commitment_key: `k${i}`, description: 'fixture', source: 'ai', last_seen_generation: 1, ...p });
      }
      return { card: card.id, call: call.id };
    };
    const quote = { kind: 'send_estimate' };
    const visit = { kind: 'schedule_visit' };
    const kept = { status: 'fulfilled' };
    const closes = [
      await cardWith(1, 'quote_promised', [{ ...quote, ...kept }]),
      await cardWith(2, 'quote_promised', [{ ...quote, status: 'dismissed', human_state: 'dismissed' }]),
      await cardWith(3, 'not_confirmed', [{ ...visit, ...kept }, { ...quote, status: 'open' }]),
    ];
    const stays = [
      await cardWith(4, 'quote_promised', [{ ...quote, status: 'open' }]),
      await cardWith(5, 'quote_promised', [{ ...quote, ...kept }, { ...quote, status: 'open' }]),
      await cardWith(6, 'quote_promised', [{ ...quote, status: 'dismissed', fulfillment: JSON.stringify({ basis: 'no_action_in_30_days' }) }]),
      await cardWith(7, 'quote_promised', [{ ...visit, ...kept }]),
      await cardWith(8, 'not_confirmed', [{ ...visit, ...kept }, { kind: 'send_appointment_confirmation', status: 'open' }]),
      await cardWith(9, 'not_confirmed', [{ kind: 'send_appointment_confirmation', ...kept }]),
      await cardWith(0, 'prior_complaint_unresolved', [{ ...quote, ...kept }, { ...visit, ...kept }]),
    ];
    await sweep.runTriageAutoResolve();
    const state = async (list) => (await Promise.all(list.map(({ card }) => db('triage_items').where({ id: card }).first('status', 'resolution_rule')))).map((c) => [c.status, c.resolution_rule]);
    expect(await state(closes)).toEqual(closes.map(() => ['resolved', 'promise_settled']));
    expect(await state(stays)).toEqual(stays.map(() => ['open', null]));
    expect((await db('call_log').where({ id: closes[0].call }).first('review_status')).review_status).toBe('resolved');
  });

  test('customer_left: a visit card closes once its customer cancels, and says why', async () => {
    const { callId, cardId } = await seedCall('CA' + '8'.repeat(30) + 'l1', { cardAgeMin: 3 * 24 * 60, bookingAgeMin: 5 * 24 * 60 });
    await sweep.runTriageAutoResolve({});
    expect((await db('triage_items').where({ id: cardId }).first('status')).status).toBe('open');
    const call = await db('call_log').where({ id: callId }).first('customer_id');
    await db('customers').where({ id: call.customer_id }).update({ pipeline_stage: 'churned', churned_at: new Date(Date.now() - 86400000).toISOString().slice(0, 10), pipeline_stage_changed_at: new Date() });
    await sweep.runTriageAutoResolve({});
    expect(await db('triage_items').where({ id: cardId }).first('status', 'resolution_rule', 'resolution_source')).toEqual({ status: 'resolved', resolution_rule: 'customer_left', resolution_source: 'auto' });
    expect((await db('call_log').where({ id: callId }).first('review_status')).review_status).toBe('resolved');
  });
});
