jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => true),
}));

jest.mock('../services/audit-log', () => ({
  auditHygieneProposalApply: jest.fn().mockResolvedValue('audit-1'),
}));

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  normalizationCandidatesForReminderContact,
  normalizationCandidatesForScheduledService,
} = require('../services/data-hygiene/normalizers');

const {
  isAutoApplyEligible,
  applyNormalizationProposal,
} = require('../services/data-hygiene/auto-apply');

describe('Phase 2 safe auto-fixes — normalizers', () => {
  test('reminder contact normalizes non-E.164 phone_e164 only when phone_key already matches and skips already-E.164', () => {
    const out = normalizationCandidatesForReminderContact({
      id: 'rc-1',
      customer_id: 'cust-1',
      phone_e164: '(941) 555-0199',
      phone_key: '9415550199',
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      resource_type: 'customer_reminder_contact',
      resource_id: 'rc-1',
      scope_type: 'customer',
      scope_id: 'cust-1',
      field: 'phone_e164',
      proposed_value: '+19415550199',
      tier: 'high',
    });
    expect(out[0].evidence.auto_apply_eligible).toBe(true);

    // Surrounding whitespace preserves raw current_value for live equality check
    const padded = normalizationCandidatesForReminderContact({
      id: 'rc-pad',
      customer_id: 'cust-1',
      phone_e164: ' +19415550199 ',
      phone_key: '9415550199',
    });
    expect(padded).toHaveLength(1);
    expect(padded[0].current_value).toBe(' +19415550199 ');
    expect(padded[0].proposed_value).toBe('+19415550199');

    // Mismatched phone_key is never touched (preserves opt-out lookup key)
    expect(normalizationCandidatesForReminderContact({
      id: 'rc-mismatch',
      customer_id: 'cust-1',
      phone_e164: '(941) 555-0199',
      phone_key: '9415550000',
    })).toEqual([]);

    const clean = normalizationCandidatesForReminderContact({
      id: 'rc-2',
      customer_id: 'cust-1',
      phone_e164: '+19415550199',
      phone_key: '9415550199',
    });
    expect(clean).toEqual([]);
  });

  test('scheduled service links property_id on 100% street+zip+unit match', () => {
    const props = [
      { id: 'prop-1', address_line1: '123 Main St', address_line2: 'Apt 2', zip: '34231' },
      { id: 'prop-2', address_line1: '123 Main St', address_line2: 'Apt 3', zip: '34231' },
    ];
    const out = normalizationCandidatesForScheduledService({
      visit: {
        id: 'visit-1',
        customer_id: 'cust-1',
        property_id: null,
        service_address_line1: '123 Main Street',
        service_address_line2: 'Unit 2',
        service_address_zip: '34231-1234',
      },
      properties: props,
      hasSecondAddressHold: false,
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      resource_type: 'scheduled_service',
      resource_id: 'visit-1',
      field: 'property_id',
      rule_id: 'visit_property_link_exact',
      current_value: null,
      proposed_value: 'prop-1',
      tier: 'high',
    });
    expect(out[0].evidence.auto_apply_eligible).toBe(true);
  });

  test('scheduled service blocks property_id link when second_service_address hold exists or unit/zip differs or multi-property blank addr', () => {
    const singleProp = [{ id: 'prop-1', address_line1: '123 Main St', address_line2: null, zip: '34231' }];
    const twoProps = [
      { id: 'prop-1', address_line1: '123 Main St', address_line2: null, zip: '34231' },
      { id: 'prop-2', address_line1: '456 Oak Ave', address_line2: null, zip: '34232' },
    ];
    // Hold blocks even exact match
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v1', customer_id: 'c1', property_id: null, service_address_line1: '123 Main St', service_address_zip: '34231' },
      properties: singleProp,
      hasSecondAddressHold: true,
    })).toEqual([]);
    // ZIP mismatch blocks
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v2', customer_id: 'c1', property_id: null, service_address_line1: '123 Main St', service_address_zip: '34239' },
      properties: singleProp,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Missing ZIP on visit blocks street-only match
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v2b', customer_id: 'c1', property_id: null, service_address_line1: '123 Main St', service_address_zip: null },
      properties: singleProp,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Inline unit matches separate address_line2 unit via addressKey
    const inlineMatch = normalizationCandidatesForScheduledService({
      visit: { id: 'v2c', customer_id: 'c1', property_id: null, service_address_line1: '123 Main St Apt 4', service_address_zip: '34231' },
      properties: [{ id: 'prop-u4', address_line1: '123 Main Street', address_line2: 'Unit 4', zip: '34231' }],
      hasSecondAddressHold: false,
    });
    expect(inlineMatch).toHaveLength(1);
    expect(inlineMatch[0].proposed_value).toBe('prop-u4');
    // Blank visit addr with 2 properties blocks
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v3', customer_id: 'c1', property_id: null, service_address_line1: null },
      properties: twoProps,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Blank street with a ZIP set is skipped (conflicting/partial address)
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v4b', customer_id: 'c1', property_id: null, service_address_line1: '', service_address_zip: '34231' },
      properties: singleProp,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Missing ZIP on a divergent street never borrows customer ZIP
    expect(normalizationCandidatesForScheduledService({
      visit: {
        id: 'v2d',
        customer_id: 'c1',
        property_id: null,
        service_address_line1: '456 Oak Ave',
        service_address_zip: null,
        customer_address_line1: '123 Main St',
        customer_zip: '34231',
      },
      properties: [{ id: 'prop-oak', address_line1: '456 Oak Ave', address_line2: null, zip: '34231' }],
      hasSecondAddressHold: false,
    })).toEqual([]);
    // City-only stamp without street is skipped (not treated as blank)
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v4d', customer_id: 'c1', property_id: null, service_address_line1: '', service_address_city: 'Naples' },
      properties: singleProp,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Blank street on an estimate-linked visit is skipped (matches anchorSoleProperty)
    expect(normalizationCandidatesForScheduledService({
      visit: { id: 'v4c', customer_id: 'c1', property_id: null, source_estimate_id: 'est-1', service_address_line1: '' },
      properties: singleProp,
      hasSecondAddressHold: false,
    })).toEqual([]);
    // Blank visit addr with 1 property succeeds
    const ok = normalizationCandidatesForScheduledService({
      visit: { id: 'v4', customer_id: 'c1', property_id: null, service_address_line1: '' },
      properties: singleProp,
      hasSecondAddressHold: false,
    });
    expect(ok).toHaveLength(1);
    expect(ok[0].proposed_value).toBe('prop-1');
  });

  test('scheduled service resets $0 included follow-up only for TWO_TREATMENT_PACKAGE_KEYS without invoices/prepay', () => {
    const baseVisit = {
      id: 'v-fu',
      customer_id: 'c1',
      property_id: 'prop-1',
      followup_included: true,
      estimated_price: '125.00',
      prepaid_amount: null,
    };
    const ok = normalizationCandidatesForScheduledService({
      visit: baseVisit,
      serviceKey: 'cockroach_control',
      hasActiveInvoice: false,
    });
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({
      resource_type: 'scheduled_service',
      field: 'estimated_price',
      rule_id: 'included_followup_zero_price',
      current_value: '125.00',
      proposed_value: '0.00',
    });
    // Active invoice blocks
    expect(normalizationCandidatesForScheduledService({
      visit: baseVisit,
      serviceKey: 'cockroach_control',
      hasActiveInvoice: true,
    })).toEqual([]);
    // Priced add-on blocks
    expect(normalizationCandidatesForScheduledService({
      visit: baseVisit,
      serviceKey: 'cockroach_control',
      hasActiveInvoice: false,
      hasAddons: true,
    })).toEqual([]);
    // Annual prepay term blocks
    expect(normalizationCandidatesForScheduledService({
      visit: { ...baseVisit, annual_prepay_term_id: 'term-1' },
      serviceKey: 'cockroach_control',
      hasActiveInvoice: false,
    })).toEqual([]);
    // Prepaid blocks
    expect(normalizationCandidatesForScheduledService({
      visit: { ...baseVisit, prepaid_amount: '50.00' },
      serviceKey: 'cockroach_control',
      hasActiveInvoice: false,
    })).toEqual([]);
    // Non-two-treatment service blocks
    expect(normalizationCandidatesForScheduledService({
      visit: baseVisit,
      serviceKey: 'pest_general_quarterly',
      hasActiveInvoice: false,
    })).toEqual([]);
  });
});

describe('Phase 2 safe auto-fixes — auto-apply guards', () => {
  test('isAutoApplyEligible accepts allowlisted Phase 2 fields and rejects unallowlisted visit fields', () => {
    const okProp = {
      status: 'pending', source: 'normalization', is_sensitive: false, tier: 'high', confidence: 0.99,
      resource_type: 'scheduled_service', field: 'property_id', proposed_value: 'prop-1',
      evidence: { auto_apply_eligible: true },
    };
    expect(isAutoApplyEligible(okProp)).toEqual({ eligible: true });
    expect(isAutoApplyEligible({ ...okProp, field: 'scheduled_date' })).toEqual({
      eligible: false,
      reason: 'field_not_allowlisted',
    });
  });

  test('applyNormalizationProposal on scheduled_service revalidates live match and uses optimistic guarded UPDATE with zero .forUpdate() locks', async () => {
    const forUpdateSpy = jest.fn();
    const updateSpy = jest.fn().mockResolvedValue(1);
    const proposalUpdateSpy = jest.fn().mockResolvedValue(1);

    const trx = jest.fn((table) => {
      if (table === 'scheduled_services as ss') {
        return {
          leftJoin: jest.fn().mockReturnThis(),
          select: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          whereRaw: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({
            id: 'visit-1',
            customer_id: 'cust-1',
            property_id: null,
            status: 'confirmed',
            service_address_line1: '123 Main St',
            service_address_line2: null,
            service_address_city: 'Sarasota',
            service_address_zip: '34231',
            customer_address_line1: '123 Main St',
            customer_address_line2: null,
          }),
          forUpdate: forUpdateSpy,
        };
      }
      if (table === 'scheduled_services') {
        const qb = {
          where: jest.fn((arg) => { if (typeof arg === 'function') arg(qb); return qb; }),
          whereNull: jest.fn().mockReturnThis(),
          orWhereNotIn: jest.fn().mockReturnThis(),
          whereRaw: jest.fn().mockReturnThis(),
          forUpdate: forUpdateSpy,
          update: updateSpy,
        };
        return qb;
      }
      if (table === 'customer_properties') {
        return {
          select: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue([
            { id: 'prop-1', address_line1: '123 Main Street', address_line2: null, city: 'Sarasota', zip: '34231' },
          ]),
        };
      }
      if (table === 'triage_items as ti') {
        return {
          leftJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          whereIn: jest.fn().mockReturnThis(),
          whereRaw: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue(null),
        };
      }
      return {
        where: jest.fn().mockReturnThis(),
        update: proposalUpdateSpy,
      };
    });
    trx.fn = { now: jest.fn(() => 'NOW()') };

    const res = await applyNormalizationProposal({
      trx,
      proposal: {
        id: 'prop-row-1',
        rule_id: 'visit_property_link_exact',
        rule_version: '1',
        source: 'normalization',
        resource_type: 'scheduled_service',
        resource_id: 'visit-1',
        scope_type: 'customer',
        scope_id: 'cust-1',
        field: 'property_id',
        current_value: null,
        proposed_value: 'prop-1',
      },
      reviewedVia: 'auto',
    });

    expect(res).toEqual({ outcome: 'applied' });
    expect(forUpdateSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith({ property_id: 'prop-1', updated_at: 'NOW()' });
  });

  test('applyNormalizationProposal on customer_reminder_contact marks stale when texts_stopped_at is set', async () => {
    const proposalUpdateSpy = jest.fn().mockResolvedValue(1);
    const trx = jest.fn((table) => {
      if (table === 'customer_reminder_contacts') {
        return {
          where: jest.fn().mockReturnThis(),
          forUpdate: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({
            id: 'rc-stopped',
            customer_id: 'cust-1',
            phone_e164: '(941) 555-0199',
            stopped_at: null,
            texts_stopped_at: '2026-11-01T00:00:00Z',
          }),
        };
      }
      return {
        where: jest.fn().mockReturnThis(),
        update: proposalUpdateSpy,
      };
    });
    trx.fn = { now: jest.fn(() => 'NOW()') };

    const res = await applyNormalizationProposal({
      trx,
      proposal: {
        id: 'prop-rc-stopped',
        rule_id: 'phone.e164',
        rule_version: '1',
        source: 'normalization',
        resource_type: 'customer_reminder_contact',
        resource_id: 'rc-stopped',
        scope_type: 'customer',
        scope_id: 'cust-1',
        field: 'phone_e164',
        current_value: '(941) 555-0199',
        proposed_value: '+19415550199',
      },
      reviewedVia: 'auto',
    });

    expect(res).toEqual({ outcome: 'stale' });
  });

  test('applyNormalizationProposal on customer_reminder_contact marks stale when duplicate phone exists for customer', async () => {
    const contactUpdateSpy = jest.fn();
    const proposalUpdateSpy = jest.fn().mockResolvedValue(1);
    let rcCalls = 0;

    const trx = jest.fn((table) => {
      if (table === 'customer_reminder_contacts') {
        rcCalls += 1;
        if (rcCalls === 1) {
          return {
            where: jest.fn().mockReturnThis(),
            forUpdate: jest.fn().mockReturnThis(),
            first: jest.fn().mockResolvedValue({ id: 'rc-1', customer_id: 'cust-1', phone_e164: '(941) 555-0199', phone_key: '9415550199' }),
          };
        }
        const dupQb = {
          where: jest.fn((arg) => { if (typeof arg === 'function') arg(dupQb); return dupQb; }),
          whereNot: jest.fn().mockReturnThis(),
          orWhere: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({ id: 'rc-existing-dup' }),
          update: contactUpdateSpy,
        };
        return dupQb;
      }
      return {
        where: jest.fn().mockReturnThis(),
        update: proposalUpdateSpy,
      };
    });
    trx.fn = { now: jest.fn(() => 'NOW()') };

    const res = await applyNormalizationProposal({
      trx,
      proposal: {
        id: 'prop-rc-1',
        rule_id: 'phone.e164',
        rule_version: '1',
        source: 'normalization',
        resource_type: 'customer_reminder_contact',
        resource_id: 'rc-1',
        scope_type: 'customer',
        scope_id: 'cust-1',
        field: 'phone_e164',
        current_value: '(941) 555-0199',
        proposed_value: '+19415550199',
      },
      reviewedVia: 'auto',
    });

    expect(res).toEqual({ outcome: 'stale' });
    expect(contactUpdateSpy).not.toHaveBeenCalled();
  });
});
