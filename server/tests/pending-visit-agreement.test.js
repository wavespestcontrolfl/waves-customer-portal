const {
  maskEmail,
  visitAgreementScope,
  loadVisitAgreementStatus,
  resendVisitAgreementEmail,
} = require('../services/pending-visit-agreement');

function createMockDb({ contracts = [], documents = [], services = [] } = {}) {
  return function mockDb(table) {
    if (table.startsWith('scheduled_services')) {
      const state = { id: null };
      const q = {
        where: (obj) => { if (obj?.id) state.id = obj.id; return q; },
        first: async () => services.find((row) => row.id === state.id) || null,
      };
      return q;
    }
    if (table.startsWith('customer_contracts')) {
      const state = { customerId: null, contractType: null, id: null };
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
    if (table.startsWith('customer_documents')) {
      const state = { filter: {} };
      const q = {
        where: (obj) => { Object.assign(state.filter, obj || {}); return q; },
        select: () => q,
        limit: async () => documents.filter((row) => (
          (!state.filter.customer_id || row.customer_id === state.filter.customer_id)
          && (!state.filter.document_type || row.document_type === state.filter.document_type)
        )),
      };
      return q;
    }
    throw new Error(`Unexpected table ${table}`);
  };
}

describe('pending-visit-agreement (pre-visit status + admin resend)', () => {
  const NOW = new Date('2026-12-18T12:00:00Z');

  test('maskEmail masks local part while preserving domain', () => {
    expect(maskEmail('maijastahlman@comcast.net')).toBe('m***@comcast.net');
    expect(maskEmail('bad-email')).toBeNull();
  });

  test('visitAgreementScope flags wood/termite treatments as distinct families and excludes pure WDO inspections', () => {
    expect(visitAgreementScope({ serviceType: 'Bora-Care Wood Treatment' })).toEqual({
      family: 'wood_treatment',
      requiresWrittenAgreement: true,
    });
    expect(visitAgreementScope({ serviceType: 'Termite Liquid Treatment' })).toEqual({
      family: 'termite_program',
      requiresWrittenAgreement: true,
    });
    expect(visitAgreementScope({ serviceType: 'WDO Inspection', completionProfile: { category: 'termite' } })).toEqual({
      family: 'wdo_inspection',
      requiresWrittenAgreement: false,
    });
    expect(visitAgreementScope({ serviceType: 'Quarterly Pest Control', completionProfile: { category: 'pest' } })).toEqual({
      family: 'pest',
      requiresWrittenAgreement: false,
    });
  });

  test('loadVisitAgreementStatus detects unsigned, expired, missing, and legacy-doc ok states', async () => {
    const visit = {
      id: 'visit-1',
      customer_id: 'cust-1',
      service_type: 'Bora-Care Wood Treatment',
      service_key_snapshot: 'bora_care',
    };

    const unsignedDb = createMockDb({
      contracts: [{
        id: 'ctr-1',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement',
        status: 'sent',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        share_token_expires_at: '2027-01-01T00:00:00Z',
        created_at: '2026-12-10T12:00:00Z',
      }],
    });
    const unsigned = await loadVisitAgreementStatus(visit, { db: unsignedDb, now: NOW });
    expect(unsigned.status).toBe('unsigned');
    expect(unsigned.contracts).toHaveLength(1);
    expect(unsigned.contracts[0]).toMatchObject({
      id: 'ctr-1',
      recipientEmailHint: 'm***@example.com',
      canResend: true,
    });

    const expiredDb = createMockDb({
      contracts: [{
        id: 'ctr-exp',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement',
        status: 'sent',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        share_token_expires_at: '2026-12-01T00:00:00Z',
        created_at: '2026-11-15T12:00:00Z',
      }],
    });
    const expired = await loadVisitAgreementStatus(visit, { db: expiredDb, now: NOW });
    expect(expired.status).toBe('expired');
    expect(expired.contracts[0].isExpired).toBe(true);

    const missingDb = createMockDb({
      contracts: [{
        id: 'ctr-lawn',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Lawn Care Service Agreement',
        status: 'sent',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        created_at: '2026-12-10T12:00:00Z',
      }],
    });
    const missing = await loadVisitAgreementStatus(visit, { db: missingDb, now: NOW });
    expect(missing.status).toBe('missing');
    expect(missing.contracts).toHaveLength(0);

    const legacyDocDb = createMockDb({
      documents: [{
        id: 'doc-1',
        customer_id: 'cust-1',
        document_type: 'service_agreement',
        title: 'Signed Bora-Care Wood Treatment Agreement',
        file_name: 'boracare-wood-treatment.pdf',
      }],
    });
    const legacyOk = await loadVisitAgreementStatus(visit, { db: legacyDocDb, now: NOW });
    expect(legacyOk.status).toBe('ok');

    // Signed Bora-Care wood-treatment agreement must NOT satisfy a termite bait-program visit
    const termiteVisit = {
      id: 'visit-termite',
      customer_id: 'cust-1',
      service_type: 'Termite Bait Station System',
      service_key_snapshot: 'termite_bait',
    };
    const crossSubtypeDb = createMockDb({
      contracts: [{
        id: 'ctr-boracare-signed',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement',
        status: 'signed',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        created_at: '2026-12-10T12:00:00Z',
      }],
    });
    const crossSubtype = await loadVisitAgreementStatus(termiteVisit, { db: crossSubtypeDb, now: NOW });
    expect(crossSubtype.status).toBe('missing');

    // Persisted status: 'expired' (after daily expireDocumentRequests sweep) still shows expired + resendable
    const persistedExpiredDb = createMockDb({
      contracts: [{
        id: 'ctr-persisted-exp',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement',
        status: 'expired',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        share_token_expires_at: '2026-12-01T00:00:00Z',
        created_at: '2026-11-15T12:00:00Z',
      }],
    });
    const persistedExpired = await loadVisitAgreementStatus(visit, { db: persistedExpiredDb, now: NOW });
    expect(persistedExpired.status).toBe('expired');
    expect(persistedExpired.contracts).toHaveLength(1);
    expect(persistedExpired.contracts[0]).toMatchObject({ id: 'ctr-persisted-exp', isExpired: true, canResend: true });

    // Signed agreement explicitly tied to a DIFFERENT estimate must NOT suppress missing-agreement warning
    const mismatchedEstimateVisit = { ...visit, source_estimate_id: 'est-new' };
    const mismatchedDb = createMockDb({
      contracts: [{
        id: 'ctr-other-est',
        customer_id: 'cust-1',
        contract_type: 'document_template',
        title: 'Bora-Care Wood Treatment Agreement',
        status: 'signed',
        recipient_email: 'maija@example.com',
        requires_signature_snapshot: true,
        document_variables_snapshot: { estimate: { id: 'est-old' } },
        created_at: '2026-12-10T12:00:00Z',
      }],
    });
    const mismatched = await loadVisitAgreementStatus(mismatchedEstimateVisit, { db: mismatchedDb, now: NOW });
    expect(mismatched.status).toBe('missing');
  });

  test('a beetle heat visit is covered by the beetle heat agreement, never by a termite or Bora-Care one', async () => {
    const visit = { id: 'v', customer_id: 'cust-1', service_type: 'Powderpost Beetle Treatment Service', service_key_snapshot: 'powderpost_beetle' };
    const completionProfile = { category: 'termite' };
    expect(visitAgreementScope({ serviceType: visit.service_type, serviceKey: 'powderpost_beetle', completionProfile })).toEqual({ family: 'beetle_heat', requiresWrittenAgreement: true });
    const signed = (document_template_key, title) => ({
      id: 'ctr', customer_id: 'cust-1', contract_type: 'document_template', document_template_key, title, document_template_category: 'service_agreement',
      status: 'signed', requires_signature_snapshot: true, created_at: '2026-12-10T12:00:00Z',
    });
    const statusWith = async (contract, of = visit) => (await loadVisitAgreementStatus(of, { db: createMockDb({ contracts: [contract] }), completionProfile, now: NOW })).status;
    const beetle = signed('service_agreement.powderpost_beetle_heat', 'Powderpost Beetle Heat Treatment Agreement');
    expect(await statusWith(beetle)).toBe('ok');
    expect(await statusWith({ ...beetle, status: 'sent' })).toBe('unsigned');
    expect(await statusWith(signed('service_agreement.termite_bait', 'Termite Bait Station Agreement'))).toBe('missing');
    expect(await statusWith(signed('service_agreement.bora_care', 'Bora-Care Wood Treatment Agreement'))).toBe('missing');
    const termiteVisit = { ...visit, service_type: 'Termite Bait Station System', service_key_snapshot: 'termite_bait' };
    expect(await statusWith(beetle, termiteVisit)).toBe('missing');
  });

  test('beetle furniture sent out asks for no agreement, and still shows one linked to the visit', async () => {
    const visit = { id: 'v', customer_id: 'cust-1', service_type: 'Powderpost Beetle Furniture Treatment Service', service_key_snapshot: 'powderpost_beetle_furniture' };
    const contract = {
      id: 'ctr', customer_id: 'cust-1', contract_type: 'document_template', title: 'Termite Bait Station Agreement', status: 'sent', requires_signature_snapshot: true, created_at: '2026-12-10T12:00:00Z',
    };
    const statusWith = (row) => loadVisitAgreementStatus(visit, { db: createMockDb({ contracts: [row] }), completionProfile: { category: 'termite' }, now: NOW });
    expect(await statusWith(contract)).toMatchObject({ status: 'ok', requiresAgreement: false, contracts: [] });
    expect(await statusWith({ ...contract, document_variables_snapshot: { visit_id: 'v' } })).toMatchObject({ status: 'unsigned', contracts: [{ id: 'ctr' }] });
  });

  test.each([
    ['Termite Bait Station System', 'termite_bait', 'termite', 'termite_program', true],
    ['Termite and Powderpost Beetle Treatment', '', 'termite', 'termite_program', true],
    ['Annual Bond Renewal', '', 'termite', 'termite_program', true],
    ['Bora-Care for Powderpost Beetles', 'bora_care', 'termite', 'wood_treatment', true],
    ['WDO Inspection', 'wdo_inspection', 'termite', 'wdo_inspection', false],
    ['Bed Bug Treatment Service', 'bed_bug_treatment', 'specialty', 'bed_bug', false],
  ])('%s is sorted as it was before beetle work had its own agreement', (serviceType, serviceKey, category, family, requiresWrittenAgreement) => {
    expect(visitAgreementScope({ serviceType, serviceKey, completionProfile: { category } })).toEqual({ family, requiresWrittenAgreement });
  });

  test('resendVisitAgreementEmail enforces customer ownership, rejects signed contracts, and masks recipient email', async () => {
    const deliver = jest.fn(async () => ({ ok: true, delivery: { recipient: 'maija@example.com' } }));
    const db = createMockDb({
      services: [{ id: 'visit-1', customer_id: 'cust-1' }],
      contracts: [
        { id: 'ctr-open', customer_id: 'cust-1', contract_type: 'document_template', status: 'sent', recipient_email: 'maija@example.com' },
        { id: 'ctr-signed', customer_id: 'cust-1', contract_type: 'document_template', status: 'signed', recipient_email: 'maija@example.com' },
        { id: 'ctr-other', customer_id: 'cust-2', contract_type: 'document_template', status: 'sent', recipient_email: 'other@example.com' },
      ],
    });

    const wrongOwner = await resendVisitAgreementEmail({ serviceId: 'visit-1', contractId: 'ctr-other', db, deliver });
    expect(wrongOwner.status).toBe(404);
    expect(deliver).not.toHaveBeenCalled();

    const alreadySigned = await resendVisitAgreementEmail({ serviceId: 'visit-1', contractId: 'ctr-signed', db, deliver });
    expect(alreadySigned.status).toBe(409);
    expect(deliver).not.toHaveBeenCalled();

    const ok = await resendVisitAgreementEmail({ serviceId: 'visit-1', contractId: 'ctr-open', db, deliver });
    expect(ok).toEqual({ ok: true, status: 200, sentTo: 'm***@example.com' });
    expect(deliver).toHaveBeenCalledWith('ctr-open', expect.any(Object), { channel: 'email', action: 'reminder' });
  });
});
