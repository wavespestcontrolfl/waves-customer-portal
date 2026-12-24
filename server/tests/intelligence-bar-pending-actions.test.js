jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.fn = { now: jest.fn(() => 'NOW()') };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const {
  paramsHash,
  stepKey,
  stableStringify,
  createPendingAction,
  claimForConfirm,
  cancelPendingAction,
  ttlMinutesFor,
  TTL_MINUTES,
  LONG_TTL_MINUTES,
  LONG_TTL_TOOL_NAMES,
} = require('../services/intelligence-bar/pending-actions');
const { UI_GATED_WRITE_TOOL_NAMES, OUTSIDE_WRITE_TOOL_NAMES } = require('../services/intelligence-bar/write-gates');

function insertBuilder(returningRow) {
  const q = {
    insert: jest.fn(() => q),
    returning: jest.fn(async () => [returningRow]),
  };
  return q;
}

function claimBuilder({ claimedRow, lookupRow }) {
  // First db('ib_pending_actions') call = the atomic UPDATE claim chain;
  // second = the .first() diagnosis lookup when the claim misses.
  const updateChain = {
    where: jest.fn(() => updateChain),
    update: jest.fn(() => updateChain),
    returning: jest.fn(async () => (claimedRow ? [claimedRow] : [])),
  };
  const lookupChain = {
    where: jest.fn(() => lookupChain),
    first: jest.fn(async () => lookupRow),
    update: jest.fn(async () => 1),
  };
  // The claim first peeks at the row to see whether its tool has a supersede
  // rule; these tools have none, so the claim then runs the plain UPDATE.
  const peekChain = {
    where: jest.fn(() => peekChain),
    first: jest.fn(async () => (claimedRow || lookupRow
      ? { tool_name: 'create_customer', params: {}, requested_by: 'admin-1', status: 'pending', expires_at: new Date(Date.now() + 60000) } : undefined)),
  };
  let call = 0;
  db.mockImplementation(() => [peekChain, updateChain, lookupChain][Math.min(call++, 2)]);
  db.fn = db.fn || { now: jest.fn(() => 'NOW()') };
  return { updateChain, lookupChain };
}

describe('pending-actions service', () => {
  beforeEach(() => jest.clearAllMocks());

  test('stableStringify is key-order independent', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, 4] } }))
      .toBe(stableStringify({ a: { c: [3, 4], d: 2 }, b: 1 }));
  });

  test('paramsHash binds tool name and params', () => {
    const h = paramsHash('create_customer', { first_name: 'Jeff' });
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(paramsHash('update_customer', { first_name: 'Jeff' })).not.toBe(h);
    expect(paramsHash('create_customer', { first_name: 'Jefe' })).not.toBe(h);
  });

  test('stored JSON preserves hashes for Date versions and omitted values', () => {
    const input = { version: new Date('2020-01-02T03:04:05Z'), ignored: undefined, values: [undefined, null] };
    expect(paramsHash('update_customer', input)).toBe(paramsHash('update_customer', JSON.parse(JSON.stringify(input))));
  });

  test('semantic steps dedupe name/ID aliases, defaults, and changing execution pins', () => {
    const one = { customer_id: 'a', customer_name: 'Synthetic Person', phone: '+1 (555) 010-1234', message: 'Synthetic message', _require_phone_match: true };
    const two = { customerId: 'a', phone: '15550101234', message: 'Synthetic message', message_type: 'manual', _ib_task_context: { version: 'later' } };
    expect(stepKey('send_sms', one)).toBe(stepKey('send_sms', two));
    expect(stepKey('send_sms', one)).not.toBe(stepKey('send_sms', { ...two, message: 'Different message' }));
  });

  const uuid = 'aabbccdd-1111-4222-8333-aabbccddeeff';
  test.each(['id', 'email_id', 'review_id', 'appointment_id', 'property_id', 'request_id', 'estimate_id',
    'estimateId', 'estimate_identifier', 'product_id', 'customer_id', 'customerId', 'lead_id', 'technician_id'])
  ('UUID selector %s has one semantic key across case', key => {
    expect(stepKey('fixture', { [key]: uuid.toUpperCase() })).toBe(stepKey('fixture', { [key]: uuid }));
  });

  test.each(['customer_ids', 'lead_ids', 'service_ids'])('UUID collection %s normalizes before deduplication and ordering', key => {
    const other = '11223344-1111-4222-8333-aabbccddeeff';
    expect(stepKey('fixture', { [key]: [uuid.toUpperCase(), other, uuid] }))
      .toBe(stepKey('fixture', { [key]: [other.toUpperCase(), uuid] }));
  });

  test('nested and preview product identity normalize without changing payloads, opaque IDs or ordered arrays', () => {
    expect(stepKey('fixture', { inventoryReview: [{ productId: uuid.toUpperCase() }] }))
      .toBe(stepKey('fixture', { inventoryReview: [{ productId: uuid }] }));
    expect(stepKey('create_restock_request', { quantity: 2 }, { product: { id: uuid.toUpperCase() }, unit: 'bottle' }))
      .toBe(stepKey('create_restock_request', { quantity: 2 }, { product: { id: uuid }, unit: 'bottle' }));
    for (const key of ['message', 'body', 'notes', 'idempotency_key']) {
      expect(stepKey('fixture', { [key]: uuid.toUpperCase() })).not.toBe(stepKey('fixture', { [key]: uuid }));
    }
    expect(stepKey('fixture', { email_id: 'OpaqueID' })).not.toBe(stepKey('fixture', { email_id: 'opaqueid' }));
    expect(stepKey('fixture', { stops: [{ id: uuid }, { id: 'other' }] }))
      .not.toBe(stepKey('fixture', { stops: [{ id: 'other' }, { id: uuid }] }));
    const input = { at: new Date('2020-01-02T03:04:05Z'), inventoryReview: [{ productId: uuid.toUpperCase() }] };
    const before = JSON.stringify(input);
    expect(stepKey('fixture', input)).toBe(stepKey('fixture', JSON.parse(before)));
    expect(stepKey('fixture', input)).not.toBe(stepKey('fixture', { ...input, at: new Date('2020-01-03T03:04:05Z') }));
    expect(JSON.stringify(input)).toBe(before);
    expect(stepKey('fixture', { product_id: uuid, quantity: 1 })).not.toBe(stepKey('fixture', { product_id: uuid, quantity: 2 }));
    expect(stepKey('fixture', { product_id: uuid })).not.toBe(stepKey('other_action', { product_id: uuid }));
  });

  test('createPendingAction stores hash, actor, and a future expiry', async () => {
    const inserted = insertBuilder({ id: 'pa-1', tool_name: 'send_sms' });
    db.mockImplementation(() => inserted);

    const row = await createPendingAction({
      toolName: 'send_sms',
      params: { customer_id: 'c1', message: 'hi' },
      summary: 'send_sms — customer_id: c1',
      requestedBy: 'admin-1',
      context: 'comms',
    });

    expect(row.id).toBe('pa-1');
    const stored = inserted.insert.mock.calls[0][0];
    expect(stored.params_hash).toBe(paramsHash('send_sms', { customer_id: 'c1', message: 'hi' }));
    expect(stored.requested_by).toBe('admin-1');
    expect(stored.status).toBe('pending');
    expect(new Date(stored.expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  test('card life is 10 minutes, or 60 for the tools that re-check at commit', () => {
    expect(TTL_MINUTES).toBe(10);
    expect(LONG_TTL_MINUTES).toBe(60);
    expect(ttlMinutesFor('send_sms')).toBe(10);
    expect(ttlMinutesFor('add_customer_property')).toBe(60);
    expect(ttlMinutesFor('some_future_tool')).toBe(10);
    expect(ttlMinutesFor(undefined)).toBe(10);
  });

  test.each([['send_sms', 10], ['create_appointment', 10], ['update_customer', 10], ['add_customer_property', 60], ['update_lead_status', 60]])(
    'createPendingAction for %s expires %i minutes out', async (toolName, minutes) => {
      const inserted = insertBuilder({ id: 'pa-ttl', tool_name: toolName });
      db.mockImplementation(() => inserted);
      const before = Date.now();
      await createPendingAction({ toolName, params: { note: 'synthetic' }, requestedBy: 'admin-1', context: 'customers' });
      const lifeMs = new Date(inserted.insert.mock.calls[0][0].expires_at).getTime() - before;
      expect(lifeMs).toBeGreaterThanOrEqual(minutes * 60000);
      expect(lifeMs).toBeLessThan(minutes * 60000 + 5000);
    });

  // Policy snapshot: change this list on purpose, with the commit-time check
  // named in pending-actions.js. Customer messages, money, deletes, merges,
  // schedule and booking changes, outside-service writes and any write with
  // no commit-time pin must stay at the short life.
  test('the 60-minute class is exactly the reviewed list and excludes comms, money and unpinned writes', () => {
    expect([...LONG_TTL_TOOL_NAMES].sort()).toEqual([
      'add_customer_property', 'add_house_note', 'adjust_stock', 'create_customer', 'create_restock_request', 'set_primary_property',
      'toggle_estimate_v2_view', 'toggle_show_one_time_option', 'update_customer_property', 'update_lead_contact',
      'update_lead_status', 'update_property_access', 'update_restock_request',
    ]);
    for (const tool of LONG_TTL_TOOL_NAMES) {
      expect(UI_GATED_WRITE_TOOL_NAMES.has(tool)).toBe(true);
      expect(OUTSIDE_WRITE_TOOL_NAMES.has(tool)).toBe(false);
    }
    const stayShort = [
      'send_sms', 'reply_via_sms', 'send_email_reply', 'send_invoice', 'resend_receipt', 'trigger_review_request',
      'submit_review_reply', 'approve_price', 'cancel_plan', 'remove_saved_payment_method', 'cancel_queued_message',
      'merge_customers', 'delete_duplicate_customer', 'remove_customer_property', 'update_customer', 'bulk_update_customers',
      'bulk_update_leads', 'create_appointment', 'reschedule_appointment', 'cancel_appointment', 'switch_appointment_property',
      'save_customer_estimate', 'reprice_future_visits', 'block_sender', 'create_pending_estimate',
      'set_railway_gate', 'redeploy_railway_service',
    ];
    for (const tool of stayShort) expect(ttlMinutesFor(tool)).toBe(10);
  });

  test('storage replaces full raw-recipient context with exact-action authorization proof', async () => {
    const inserted = insertBuilder({ id: 'pa-redacted', tool_name: 'send_sms' });
    db.mockImplementation(() => inserted);
    await createPendingAction({ toolName: 'send_sms', requestedBy: 'admin-1', params: {
      phone: '+15550101234', message: 'Approved synthetic message',
      _ib_task_context: { targets: [], explicitPhones: ['5550101234'], requestPhrase: 'Private full prompt',
        candidates: [{ label: 'Private candidate', address: 'Private address' }], page: { records: { private: 'Private page data' } } },
    } });
    const stored = inserted.insert.mock.calls[0][0];
    const params = JSON.parse(stored.params);
    expect(JSON.stringify(params._ib_task_context)).not.toMatch(/Private|5550101234/);
    expect(params._ib_task_context.actionBinding).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.params_hash).toBe(paramsHash('send_sms', params));
  });

  test('claim succeeds when the atomic update wins and the hash matches', async () => {
    const params = { customer_id: 'c1', message: 'hi' };
    claimBuilder({
      claimedRow: {
        id: 'pa-1', tool_name: 'send_sms', params,
        params_hash: paramsHash('send_sms', params), requested_by: 'admin-1', status: 'confirmed',
      },
    });

    const claim = await claimForConfirm('pa-1', 'admin-1');
    expect(claim.error).toBeUndefined();
    expect(claim.action.tool_name).toBe('send_sms');
    expect(claim.action.params).toEqual(params);
  });

  test('replay: second claim finds no pending row and reports already_used', async () => {
    claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-1', requested_by: 'admin-1', status: 'confirmed' },
    });
    expect(await claimForConfirm('pa-1', 'admin-1')).toEqual({ error: 'already_used' });
  });

  test('actor mismatch is rejected even for a live pending row', async () => {
    claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-1', requested_by: 'admin-1', status: 'pending' },
    });
    expect(await claimForConfirm('pa-1', 'tech-9')).toEqual({ error: 'actor_mismatch' });
  });

  test('expired pending rows cannot be claimed', async () => {
    claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-1', requested_by: 'admin-1', status: 'pending' },
    });
    expect(await claimForConfirm('pa-1', 'admin-1')).toEqual({ error: 'expired' });
  });

  test('cancelled rows report cancelled; unknown ids report not_found', async () => {
    claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-1', requested_by: 'admin-1', status: 'cancelled' },
    });
    expect(await claimForConfirm('pa-1', 'admin-1')).toEqual({ error: 'cancelled' });

    claimBuilder({ claimedRow: null, lookupRow: undefined });
    expect(await claimForConfirm('pa-x', 'admin-1')).toEqual({ error: 'not_found' });
  });

  test('hash mismatch cancels the row and refuses execution', async () => {
    const { lookupChain } = claimBuilder({
      claimedRow: {
        id: 'pa-1', tool_name: 'send_sms', params: { customer_id: 'c1', message: 'TAMPERED' },
        params_hash: paramsHash('send_sms', { customer_id: 'c1', message: 'hi' }),
        requested_by: 'admin-1', status: 'confirmed',
      },
    });

    expect(await claimForConfirm('pa-1', 'admin-1')).toEqual({ error: 'hash_mismatch' });
    expect(lookupChain.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  });

  test('cancelPendingAction only cancels your own pending rows', async () => {
    const chain = {
      where: jest.fn(() => chain),
      update: jest.fn(async () => 0),
    };
    db.mockImplementation(() => chain);
    expect(await cancelPendingAction('pa-1', 'tech-9')).toEqual({ cancelled: false });
    expect(chain.where).toHaveBeenCalledWith({ id: 'pa-1', status: 'pending', requested_by: 'tech-9' });
  });

  test('claimForConfirm enforces excludeContexts (NULL-safe) and requiredContext without consuming mismatched rows', async () => {
    const params = { gate_name: 'GATE_X', value: 'true' };
    const hash = paramsHash('set_railway_gate', params);
    const future = new Date(Date.now() + 60000);

    // 1. NULL context card succeeds through IB excludeContexts=['settings_gate_flip']
    const nullCtx = claimBuilder({
      claimedRow: { id: 'pa-null', tool_name: 'set_railway_gate', params, params_hash: hash, requested_by: 'admin-1', context: null, status: 'confirmed' },
    });
    const okNull = await claimForConfirm('pa-null', 'admin-1', { excludeContexts: ['settings_gate_flip'] });
    expect(okNull.error).toBeUndefined();
    // Verify the atomic WHERE callback uses whereNull('context').orWhereNotIn('context', ...)
    const whereFns = nullCtx.updateChain.where.mock.calls.map(([arg]) => arg).filter((a) => typeof a === 'function');
    const qb = { whereNull: jest.fn(() => qb), orWhereNotIn: jest.fn(() => qb), orWhere: jest.fn(() => qb) };
    whereFns[whereFns.length - 1](qb);
    expect(qb.whereNull).toHaveBeenCalledWith('context');
    expect(qb.orWhereNotIn).toHaveBeenCalledWith('context', ['settings_gate_flip']);

    // 2. settings_gate_flip card refused by IB excludeContexts without modifying status
    const rejectedIb = claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-set', requested_by: 'admin-1', context: 'settings_gate_flip', status: 'pending', expires_at: future },
    });
    expect(await claimForConfirm('pa-set', 'admin-1', { excludeContexts: ['settings_gate_flip'] })).toEqual({ error: 'context_mismatch' });
    expect(rejectedIb.lookupChain.update).not.toHaveBeenCalled();

    // 3. IB card (context: null or 'dashboard') refused by Settings requiredContext='settings_gate_flip'
    const rejectedSettings = claimBuilder({
      claimedRow: null,
      lookupRow: { id: 'pa-ib', requested_by: 'admin-1', context: null, status: 'pending', expires_at: future },
    });
    expect(await claimForConfirm('pa-ib', 'admin-1', { requiredContext: 'settings_gate_flip' })).toEqual({ error: 'context_mismatch' });
    expect(rejectedSettings.updateChain.where).toHaveBeenCalledWith('context', 'settings_gate_flip');
    expect(rejectedSettings.lookupChain.update).not.toHaveBeenCalled();
  });
});
