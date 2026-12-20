const {
  CLOSEOUT_CLAIM_EVENT,
  CLOSEOUT_SENT_EVENT,
  loadCloseoutPendingAgreements,
  buildCloseoutPendingAgreementAppend,
  triggerCloseoutPendingAgreementReminder,
  requestPublicReportAgreementEmail,
} = require('../services/closeout-pending-agreement');

function createMockDb({
  contracts = [], events = [], services = [], properties = [{ id: 'prop-1', customer_id: 'cust-1' }],
  customers = [{ id: 'cust-1', active: true, deleted_at: null }],
} = {}) {
  const eventStore = [...events];
  let nextId = 1;
  let txQueue = Promise.resolve();

  function mockDb(table) {
    if (table.startsWith('customers')) {
      const state = { id: null };
      const q = {
        where: (obj) => { if (obj?.id) state.id = obj.id; return q; },
        first: async () => customers.find((row) => row.id === state.id) || null,
      };
      return q;
    }
    if (table.startsWith('scheduled_services')) {
      const state = { id: null };
      const q = {
        where: (obj) => { if (obj?.id) state.id = obj.id; return q; },
        first: async () => services.find((row) => row.id === state.id) || null,
      };
      return q;
    }
    if (table.startsWith('customer_properties')) {
      const state = { customerId: null };
      const q = {
        where: (obj) => { if (obj?.customer_id) state.customerId = obj.customer_id; return q; },
        select: () => q,
        limit: async (n) => properties.filter((p) => !state.customerId || p.customer_id === state.customerId).slice(0, n),
      };
      return q;
    }
    if (table.startsWith('customer_contracts')) {
      const state = { id: null, customerId: null, contractType: null };
      const q = {
        leftJoin: () => q,
        where: (col, val) => {
          if (typeof col === 'object' && col) {
            if (col.id) state.id = col.id;
            if (col.customer_id) state.customerId = col.customer_id;
            if (col.contract_type) state.contractType = col.contract_type;
          } else {
            if (col === 'cc.customer_id') state.customerId = val;
            if (col === 'cc.contract_type') state.contractType = val;
          }
          return q;
        },
        select: () => q,
        orderBy: () => q,
        first: async () => contracts.find((row) => (
          (!state.id || row.id === state.id)
          && (!state.customerId || row.customer_id === state.customerId)
          && (!state.contractType || row.contract_type === state.contractType)
        )) || null,
        limit: async () => contracts.filter((row) => (
          (!state.customerId || row.customer_id === state.customerId)
          && (!state.contractType || row.contract_type === state.contractType)
        )),
      };
      return q;
    }
    if (table.startsWith('customer_contract_events')) {
      const state = { id: null, contractId: null, contractIds: null, eventType: null, eventTypes: null, cutoff: null };
      const q = {
        where: (a, b, c) => {
          if (typeof a === 'object' && a) {
            if (a.id) state.id = a.id;
            if (a.contract_id) state.contractId = a.contract_id;
            if (a.event_type) state.eventType = a.event_type;
          }
          if (a === 'created_at' && b === '>=') state.cutoff = c;
          return q;
        },
        whereIn: (col, vals) => {
          if (col === 'event_type') state.eventTypes = new Set(vals);
          if (col === 'contract_id') state.contractIds = new Set(vals.map(String));
          return q;
        },
        first: async () => eventStore.find((ev) => (
          (!state.contractId || ev.contract_id === state.contractId)
          && (!state.eventType || ev.event_type === state.eventType)
        )) || null,
        select: async () => eventStore.filter((ev) => (
          (!state.contractId || ev.contract_id === state.contractId)
          && (!state.contractIds || state.contractIds.has(String(ev.contract_id)))
          && (!state.eventType || ev.event_type === state.eventType)
          && (!state.eventTypes || state.eventTypes.has(ev.event_type))
          && (!state.cutoff || new Date(ev.created_at) >= new Date(state.cutoff))
        )),
        insert: (row) => ({
          returning: async () => {
            const id = `claim-${nextId++}`;
            eventStore.push({ id, ...row });
            return [{ id }];
          },
        }),
        update: async (patch) => {
          const hit = eventStore.find((ev) => (!state.id || ev.id === state.id) && (!state.eventType || ev.event_type === state.eventType));
          if (hit) Object.assign(hit, patch);
          return hit ? 1 : 0;
        },
        del: async () => {
          const idx = eventStore.findIndex((ev) => (!state.id || ev.id === state.id) && (!state.eventType || ev.event_type === state.eventType));
          if (idx >= 0) eventStore.splice(idx, 1);
          return idx >= 0 ? 1 : 0;
        },
      };
      return q;
    }
    throw new Error(`Unexpected table ${table}`);
  }

  mockDb.raw = async () => ({ rows: [] });
  mockDb.transaction = (fn) => {
    const run = txQueue.then(() => fn(mockDb));
    txQueue = run.catch(() => {});
    return run;
  };
  mockDb._events = eventStore;
  return mockDb;
}

describe('closeout-pending-agreement', () => {
  const ORIGINAL_GATE = process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL;
  const NOW = new Date('2026-12-18T12:00:00Z');
  const VISIT_DATE = '2026-12-16';

  afterEach(() => {
    if (ORIGINAL_GATE === undefined) delete process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL;
    else process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = ORIGINAL_GATE;
  });

  test('email append is fail-closed when gate is off, excludes drafts/expired/missing recipient_email, and carries no raw token', async () => {
    const db = createMockDb({
      contracts: [
        {
          id: 'ctr-draft', customer_id: 'cust-1', contract_type: 'document_template',
          title: 'Bora-Care Wood Treatment Agreement (Draft)', status: 'draft',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
        },
        {
          id: 'ctr-no-recipient', customer_id: 'cust-1', contract_type: 'document_template',
          title: 'Bora-Care Wood Treatment Agreement (No Recipient)', status: 'sent',
          recipient_email: null, customer_email: 'fallback@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
        },
        {
          id: 'ctr-expired', customer_id: 'cust-1', contract_type: 'document_template',
          title: 'Bora-Care Wood Treatment Agreement (Expired)', status: 'sent',
          share_token_expires_at: '2026-12-10T00:00:00Z',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-01T12:00:00Z',
        },
        {
          id: 'ctr-live', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_document_type: 'service_agreement',
          title: 'Bora-Care Wood Treatment Agreement', status: 'sent',
          share_token_expires_at: '2027-01-01T00:00:00Z',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
        },
        {
          id: 'ctr-prep-form', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_document_type: 'prep_form',
          title: 'Bora-Care Preparation Checklist', status: 'sent',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
        },
      ],
    });

    delete process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL;
    expect(await buildCloseoutPendingAgreementAppend({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, reportUrl: 'https://portal.wavespestcontrol.com/report/abc123', db, now: NOW,
    })).toBeNull();

    process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = 'true';
    const live = await buildCloseoutPendingAgreementAppend({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, reportUrl: 'https://portal.wavespestcontrol.com/report/abc123', db, now: NOW,
    });
    expect(live).not.toBeNull();
    expect(live.contracts.map((c) => c.id)).toEqual(['ctr-live']);
    expect(live.html).toContain('https://portal.wavespestcontrol.com/report/abc123#pending-agreement');
    expect(live.html).not.toContain('/contract/');
  });

  test('old report tokens and multi-property customers reject unlinked agreements', async () => {
    process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = 'true';
    const contract = {
      id: 'ctr-new', customer_id: 'cust-1', contract_type: 'document_template',
      document_template_document_type: 'service_agreement',
      title: 'Bora-Care Wood Treatment Agreement', status: 'sent',
      recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
    };
    const oldVisitDb = createMockDb({ contracts: [contract] });
    expect(await loadCloseoutPendingAgreements({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: '2026-10-01', db: oldVisitDb, now: NOW,
    })).toEqual([]);

    const multiPropDb = createMockDb({
      contracts: [contract],
      properties: [{ id: 'p1', customer_id: 'cust-1' }, { id: 'p2', customer_id: 'cust-1' }],
    });
    expect(await loadCloseoutPendingAgreements({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: multiPropDb, now: NOW,
    })).toEqual([]);

    // Superseded, replaced, or conflicting-snapshot-date agreements are excluded; unmatched public requests return uniform 404
    const supersededDb = createMockDb({
      contracts: [
        { ...contract, id: 'ctr-sup' },
        { ...contract, id: 'ctr-wrong-date', document_variables_snapshot: { service: { date: '2026-11-01' } } },
        { ...contract, id: 'ctr-replaced', document_template_key: 'service_agreement.bora_care', created_at: '2026-12-10T00:00:00Z' },
        { ...contract, id: 'ctr-newer-signed', document_template_key: 'service_agreement.bora_care', status: 'signed', created_at: '2026-12-16T00:00:00Z' },
      ],
      events: [{ id: 'ev-sup', contract_id: 'ctr-sup', event_type: 'superseded_reprocessed', created_at: '2026-12-16T00:00:00Z' }],
    });
    expect(await loadCloseoutPendingAgreements({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: supersededDb, now: NOW,
    })).toEqual([]);
    const missingRes = await requestPublicReportAgreementEmail({
      contractId: 'ctr-sup', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: supersededDb, now: NOW,
    });
    expect(missingRes).toEqual({ ok: false, status: 404, error: 'Report not found' });
  });

  test('triggerCloseoutPendingAgreementReminder caps to 1 email, preserves recent active links, and sets actorType=system', async () => {
    process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = 'true';
    const contracts = [
      {
        id: 'ctr-1', customer_id: 'cust-1', contract_type: 'document_template',
        document_template_document_type: 'service_agreement',
        title: 'Bora-Care Wood Treatment Agreement', status: 'sent',
        recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
      },
      {
        id: 'ctr-2', customer_id: 'cust-1', contract_type: 'document_template',
        document_template_document_type: 'service_agreement',
        title: 'Bora-Care Wood Treatment Agreement 2', status: 'sent',
        recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-14T12:00:00Z',
      },
    ];
    const deliver = jest.fn(async () => ({ ok: true }));
    // Recent active share link / SMS suppresses automatic rotation so live tokens are never invalidated
    const recentLinkDb = createMockDb({
      contracts,
      events: [
        { id: 'ev-share', contract_id: 'ctr-1', event_type: 'share_link_created', created_at: '2026-12-18T11:55:00Z' },
        { id: 'ev-sms', contract_id: 'ctr-1', event_type: 'sms_sent', created_at: '2026-12-18T11:56:00Z' },
      ],
    });
    const skipped = await triggerCloseoutPendingAgreementReminder({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: recentLinkDb, deliver, now: NOW,
    });
    expect(skipped).toEqual({ attempted: 1, sent: 0, skippedCooldown: 1 });
    expect(deliver).not.toHaveBeenCalled();

    // Outside the 12h window, or when only a rolled-back deliveryGenerated link exists, automatic closeout sends once
    const quietDb = createMockDb({
      contracts,
      events: [
        { id: 'ev-old', contract_id: 'ctr-1', event_type: 'email_sent', created_at: '2026-12-16T08:00:00Z' },
        { id: 'ev-rolled-back', contract_id: 'ctr-1', event_type: 'share_link_created', metadata: { deliveryGenerated: true }, created_at: '2026-12-18T11:58:00Z' },
      ],
    });
    const sent = await triggerCloseoutPendingAgreementReminder({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: quietDb, deliver, now: NOW,
    });
    expect(sent).toEqual({ attempted: 1, sent: 1, skippedCooldown: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      'ctr-1',
      expect.objectContaining({ actorType: 'system' }),
      expect.objectContaining({ channel: 'email', action: 'reminder', expectedCustomerId: 'cust-1', expectedRecipientEmail: 'maija@example.com' }),
    );
    expect(quietDb._events.some((e) => e.event_type === CLOSEOUT_SENT_EVENT)).toBe(true);
    const second = await triggerCloseoutPendingAgreementReminder({
      customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: quietDb, deliver, now: NOW,
    });
    expect(second).toEqual({ attempted: 1, sent: 0, skippedCooldown: 1 });
  });

  test('atomic claim prevents concurrent double-sends and releases on delivery failure so retries work', async () => {
    process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = 'true';
    const contracts = [{
      id: 'ctr-race', customer_id: 'cust-1', contract_type: 'document_template',
      document_template_document_type: 'service_agreement',
      title: 'Bora-Care Wood Treatment Agreement', status: 'sent',
      recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
    }];
    const db = createMockDb({ contracts });

    let releaseFirst;
    const firstPending = new Promise((r) => { releaseFirst = r; });
    const deliverSlow = jest.fn(async () => {
      await firstPending;
      return { ok: true, signingUrl: 'https://portal.wavespestcontrol.com/contract/SECRET' };
    });

    const p1 = requestPublicReportAgreementEmail({ contractId: 'ctr-race', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db, deliver: deliverSlow, now: NOW });
    const p2 = requestPublicReportAgreementEmail({ contractId: 'ctr-race', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db, deliver: deliverSlow, now: NOW });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(429);
    expect(deliverSlow).toHaveBeenCalledTimes(1);
    expect(deliverSlow).toHaveBeenCalledWith(
      'ctr-race',
      expect.objectContaining({ actorType: 'customer' }),
      expect.objectContaining({
        expectedCustomerId: 'cust-1',
        expectedRecipientEmail: 'maija@example.com',
        requireLiveUnexpired: true,
        deliverySource: 'closeout_reminder',
      }),
    );
    expect(JSON.stringify(r1)).not.toContain('SECRET');

    const failDb = createMockDb({ contracts });
    const deliverFailThenOk = jest.fn().mockResolvedValueOnce({ ok: false, code: 'SENDGRID_DOWN' }).mockResolvedValueOnce({ ok: true });
    expect((await requestPublicReportAgreementEmail({ contractId: 'ctr-race', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: failDb, deliver: deliverFailThenOk, now: NOW })).status).toBe(503);
    expect(failDb._events.filter((e) => e.event_type === CLOSEOUT_CLAIM_EVENT)).toHaveLength(0);
    expect((await requestPublicReportAgreementEmail({ contractId: 'ctr-race', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: failDb, deliver: deliverFailThenOk, now: NOW })).status).toBe(200);
  });

  test('excludes inactive customers, allowlists public fields, and scopes replacement checks by property', async () => {
    process.env.GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL = 'true';
    const inactiveDb = createMockDb({
      customers: [{ id: 'cust-1', active: false, deleted_at: null }],
      contracts: [{
        id: 'ctr-live', customer_id: 'cust-1', contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement', status: 'sent',
        recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
      }],
    });
    expect(await loadCloseoutPendingAgreements({ customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: inactiveDb, now: NOW })).toEqual([]);

    const multiPropDb = createMockDb({
      properties: [{ id: 'prop-a', customer_id: 'cust-1' }, { id: 'prop-b', customer_id: 'cust-1' }],
      contracts: [
        {
          id: 'ctr-prop-a', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_key: 'service_agreement.termite_annual',
          title: 'Termite Agreement (Prop A)', status: 'sent',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true,
          document_variables_snapshot: { scheduled_service_id: 'visit-a', property_id: 'prop-a' },
          created_at: '2026-12-10T12:00:00Z',
        },
        {
          id: 'ctr-prop-b', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_key: 'service_agreement.termite_annual',
          title: 'Termite Agreement (Prop B)', status: 'signed',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true,
          document_variables_snapshot: { scheduled_service_id: 'visit-b', property_id: 'prop-b' },
          created_at: '2026-12-15T12:00:00Z',
        },
      ],
    });
    const list = await loadCloseoutPendingAgreements({ customerId: 'cust-1', serviceType: 'Termite', visitId: 'visit-a', visitDate: VISIT_DATE, db: multiPropDb, now: NOW });
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('ctr-prop-a');
    expect(Object.keys(list[0]).sort()).toEqual(['id', 'isExpired', 'recipientEmailHint', 'status', 'title']);

    // Unsafe title falls back to neutral label, active reminder_claimed blocks, completed SMS reminder_claimed does not block public resend
    const unsafeDb = createMockDb({
      contracts: [{
        id: 'ctr-unsafe', customer_id: 'cust-1', contract_type: 'document_template',
        document_template_document_type: 'service_agreement',
        title: 'Bora-Care 100% Safe Nontoxic Guarantee', status: 'sent',
        recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
      }],
      events: [{ id: 'ev-sched', contract_id: 'ctr-unsafe', event_type: 'reminder_claimed', metadata: { reminderOffsetDays: 3 }, created_at: '2026-12-18T11:55:00Z' }],
    });
    const screened = await loadCloseoutPendingAgreements({ customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: unsafeDb, now: NOW });
    expect(screened).toHaveLength(1);
    expect(screened[0].title).toBe('Service Agreement');
    const deliver = jest.fn(async () => ({ ok: true }));
    const blocked = await triggerCloseoutPendingAgreementReminder({ customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: unsafeDb, deliver, now: NOW });
    expect(blocked).toEqual({ attempted: 1, sent: 0, skippedCooldown: 1 });
    expect(deliver).not.toHaveBeenCalled();

    // Once that scheduled SMS reminder completes, public customer resend is allowed
    unsafeDb._events.push({ id: 'ev-done', contract_id: 'ctr-unsafe', event_type: 'reminder_sent', metadata: { channel: 'sms', reminderOffsetDays: 3 }, created_at: '2026-12-18T11:56:00Z' });
    const pubRes = await requestPublicReportAgreementEmail({ contractId: 'ctr-unsafe', customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: unsafeDb, deliver, now: NOW });
    expect(pubRes.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);

    // Bundled estimate link does NOT leak termite agreement onto a pest visit
    const bundledDb = createMockDb({
      contracts: [{
        id: 'ctr-termite', customer_id: 'cust-1', contract_type: 'document_template',
        document_template_document_type: 'service_agreement',
        title: 'Termite Protection Agreement', status: 'sent',
        recipient_email: 'maija@example.com', requires_signature_snapshot: true,
        document_variables_snapshot: { estimate_id: 'est-bundle' }, created_at: '2026-12-15T12:00:00Z',
      }],
    });
    expect(await loadCloseoutPendingAgreements({ customerId: 'cust-1', serviceType: 'Quarterly Pest Control', sourceEstimateId: 'est-bundle', visitDate: VISIT_DATE, db: bundledDb, now: NOW })).toEqual([]);

    // Newer third_party or legacy_unverified request with same template does NOT supersede an open customer agreement
    const tpDoesNotSupersedeDb = createMockDb({
      contracts: [
        {
          id: 'ctr-cust-open', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_key: 'service_agreement.boracare_wood_treatment',
          document_template_document_type: 'service_agreement',
          title: 'Bora-Care Wood Treatment Agreement', status: 'sent', recipient_type: 'customer',
          recipient_email: 'maija@example.com', requires_signature_snapshot: true, created_at: '2026-12-15T12:00:00Z',
        },
        {
          id: 'ctr-tp-newer', customer_id: 'cust-1', contract_type: 'document_template',
          document_template_key: 'service_agreement.boracare_wood_treatment',
          document_template_document_type: 'service_agreement',
          title: 'Bora-Care Wood Treatment Agreement', status: 'sent', recipient_type: 'third_party',
          recipient_email: 'pm@rental.example', requires_signature_snapshot: true, created_at: '2026-12-16T12:00:00Z',
        },
      ],
    });
    const stillOpen = await loadCloseoutPendingAgreements({ customerId: 'cust-1', serviceType: 'Bora-Care', visitDate: VISIT_DATE, db: tpDoesNotSupersedeDb, now: NOW });
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0].id).toBe('ctr-cust-open');
  });
});
