'use strict';

const {
  HARD_PROOF_SHADOW_ACTION,
  witnessChangeSignature,
  evaluateHardDbProof,
  recordHardProofShadow,
} = require('../services/sms-hard-proof-shadow');

describe('sms-hard-proof-shadow (Opus change-only guard + 2-week hard DB proof)', () => {
  const baseCommitment = {
    id: 'comm-1',
    party: 'waves',
    kind: 'send_estimate',
    due_at: '2026-12-01T18:00:00Z',
    sms_context: {
      customer_id: 'cust-1',
      property_id: 'prop-1',
      source_at: '2026-12-01T14:00:00Z',
    },
  };

  test('witnessChangeSignature ignores repeat email pixel opens/clicks while busting on real status change', () => {
    const firstOpen = {
      records: [{
        ref: 'email_delivery:em-1',
        type: 'email_delivery',
        id: 'em-1',
        status: 'delivered',
        sent_at: '2026-12-01T14:05:00Z',
        delivered_at: '2026-12-01T14:05:05Z',
        opened_at: '2026-12-01T14:10:00Z',
        clicked_at: null,
        bounced_at: null,
        recipient_type: 'customer',
        recipient_id: 'cust-1',
      }],
      failures: [],
    };
    const repeatOpen = {
      records: [{
        ...firstOpen.records[0],
        opened_at: '2026-12-01T16:45:00Z',
      }],
      failures: [],
    };
    const neverOpened = {
      records: [{
        ...firstOpen.records[0],
        opened_at: null,
      }],
      failures: [],
    };
    const sig1 = witnessChangeSignature(baseCommitment, firstOpen);
    const sig2 = witnessChangeSignature(baseCommitment, repeatOpen);
    const sig0 = witnessChangeSignature(baseCommitment, neverOpened);

    expect(sig1).toBe(sig2);
    expect(sig0).not.toBe(sig1);
    const sigDescChanged = witnessChangeSignature(
      { ...baseCommitment, description: 'Send revised quote' },
      firstOpen,
    );
    const sigEvidChanged = witnessChangeSignature(
      { ...baseCommitment, evidence: [{ quote: 'Email the quote today' }] },
      firstOpen,
    );
    const sigPropChanged = witnessChangeSignature(baseCommitment, {
      records: [{ ...firstOpen.records[0], property_id: 'prop-2', address_property_id: 'prop-9' }],
      failures: [],
    });
    const sigCtxChanged = witnessChangeSignature(
      { ...baseCommitment, sms_context: { ...baseCommitment.sms_context, property_id: 'prop-2' } },
      firstOpen,
    );
    const sigBookkeeping = witnessChangeSignature(
      {
        ...baseCommitment,
        sms_context: {
          ...baseCommitment.sms_context,
          fulfillment_check: { verdict: 'open', retry_after: '2026-12-01T19:00:00Z' },
          thread_check: { verdict: 'open' },
          event_seen_at: '2026-12-01T17:00:00Z',
          event_seen_customer_id: 'cust-1',
          event_attempted_at: '2026-12-01T17:05:00Z',
          event_attempted_through: '2026-12-01T17:05:00Z',
        },
      },
      repeatOpen,
    );
    expect(sigDescChanged).not.toBe(sig1);
    expect(sigEvidChanged).not.toBe(sig1);
    expect(sigPropChanged).not.toBe(sig1);
    expect(sigCtxChanged).not.toBe(sig1);
    expect(sigBookkeeping).toBe(sig1);
  });

  test('evaluateHardDbProof matches deterministic witnesses by commitment kind', () => {
    const empty = evaluateHardDbProof(baseCommitment, { records: [], failures: [] });
    expect(empty).toEqual({ verdict: 'open', basis: 'no_records', record_type: null, record_id: null });

    const withEstimate = evaluateHardDbProof(baseCommitment, {
      records: [{
        ref: 'estimate:est-1',
        type: 'estimate',
        id: 'est-1',
        status: 'sent',
        sent_at: '2026-12-01T14:10:00Z',
        handed_off_at: '2026-12-01T14:10:05Z',
        created_at: '2026-12-01T14:10:00Z',
        property_id: 'prop-1',
      }],
      failures: [],
    });
    expect(withEstimate).toMatchObject({
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: 'estimate',
      record_id: 'est-1',
    });

    const cancelledVisit = evaluateHardDbProof(
      { ...baseCommitment, kind: 'schedule_visit' },
      {
        records: [{
          ref: 'visit:v-1',
          type: 'visit',
          id: 'v-1',
          status: 'cancelled',
          created_at: '2026-12-01T14:10:00Z',
          property_id: 'prop-1',
        }],
        failures: [],
      },
    );
    expect(cancelledVisit.verdict).toBe('open');

    const bookedVisit = evaluateHardDbProof(
      { ...baseCommitment, kind: 'schedule_visit' },
      {
        records: [{
          ref: 'visit:v-2',
          type: 'visit',
          id: 'v-2',
          status: 'confirmed',
          booked_at: '2026-12-01T14:10:00Z',
          created_at: '2026-12-01T14:10:00Z',
          property_id: 'prop-1',
        }],
        failures: [],
      },
      { eventOnly: true },
    );
    expect(bookedVisit).toMatchObject({
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: 'visit',
      record_id: 'v-2',
    });

    const eventOnlyEst = evaluateHardDbProof(baseCommitment, withEstimate, { eventOnly: true });
    expect(eventOnlyEst.verdict).toBe('open');

    const namedEmailCommitment = {
      ...baseCommitment,
      kind: 'send_estimate',
      evidence: [{ quote: 'Email estimate to pat@example.com today' }],
    };
    const estUuid = '11111111-1111-4111-8111-111111111111';
    const withLinkedDelivery = evaluateHardDbProof(namedEmailCommitment, {
      records: [
        {
          ref: 'email_delivery:del-1',
          type: 'email_delivery',
          id: 'del-1',
          status: 'delivered',
          trigger_event_id: `estimate_delivery:${estUuid}`,
          recipient_type: 'customer',
          recipient_email_snapshot: 'pat@example.com',
          sent_at: '2026-12-01T14:10:05Z',
          delivered_at: '2026-12-01T14:10:10Z',
          created_at: '2026-12-01T14:10:05Z',
        },
        {
          ref: `estimate:${estUuid}`,
          type: 'estimate',
          id: estUuid,
          status: 'sent',
          sent_at: '2026-12-01T14:10:00Z',
          handed_off_at: '2026-12-01T14:10:05Z',
          created_at: '2026-12-01T14:10:00Z',
          property_id: 'prop-1',
        },
      ],
      failures: [],
    });
    expect(withLinkedDelivery).toMatchObject({
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: 'email_delivery',
      record_id: 'del-1',
    });

    const confirmCommitment = {
      ...baseCommitment,
      kind: 'send_appointment_confirmation',
      evidence: [{ quote: 'Email confirmation to pat@example.com' }],
    };
    const unrelatedReceipt = evaluateHardDbProof(confirmCommitment, {
      records: [{
        ref: 'email_delivery:del-receipt',
        type: 'email_delivery',
        id: 'del-receipt',
        status: 'delivered',
        trigger_event_id: 'invoice_receipt:inv-99',
        recipient_type: 'customer',
        recipient_email_snapshot: 'pat@example.com',
        sent_at: '2026-12-01T14:10:05Z',
        delivered_at: '2026-12-01T14:10:10Z',
        created_at: '2026-12-01T14:10:05Z',
      }],
      failures: [],
    });
    expect(unrelatedReceipt.verdict).toBe('open');

    const otherPropConfirm = evaluateHardDbProof(confirmCommitment, {
      records: [
        {
          ref: 'visit:v-other',
          type: 'visit',
          id: 'v-other',
          status: 'confirmed',
          property_id: 'prop-2',
          created_at: '2026-12-01T14:05:00Z',
        },
        {
          ref: 'email_delivery:del-other',
          type: 'email_delivery',
          id: 'del-other',
          status: 'delivered',
          trigger_event_id: 'appointment.confirmation:v-other',
          recipient_type: 'customer',
          recipient_email_snapshot: 'pat@example.com',
          sent_at: '2026-12-01T14:10:05Z',
          delivered_at: '2026-12-01T14:10:10Z',
          created_at: '2026-12-01T14:10:05Z',
        },
      ],
      failures: [],
    });
    expect(otherPropConfirm.verdict).toBe('open');

    const matchingConfirm = evaluateHardDbProof(confirmCommitment, {
      records: [
        {
          ref: 'visit:v-match',
          type: 'visit',
          id: 'v-match',
          status: 'confirmed',
          property_id: 'prop-1',
          created_at: '2026-12-01T14:05:00Z',
        },
        {
          ref: 'email_delivery:del-confirm',
          type: 'email_delivery',
          id: 'del-confirm',
          status: 'delivered',
          trigger_event_id: 'appointment.confirmation:v-match',
          recipient_type: 'customer',
          recipient_email_snapshot: 'pat@example.com',
          sent_at: '2026-12-01T14:10:05Z',
          delivered_at: '2026-12-01T14:10:10Z',
          created_at: '2026-12-01T14:10:05Z',
        },
      ],
      failures: [],
    });
    expect(matchingConfirm).toMatchObject({
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: 'email_delivery',
      record_id: 'del-confirm',
    });

    const callbackPromise = {
      ...baseCommitment,
      kind: 'callback',
      sms_context: { ...baseCommitment.sms_context, basis: 'promise' },
    };
    const withCallback = evaluateHardDbProof(callbackPromise, {
      records: [{
        ref: 'call:call-120',
        type: 'call',
        id: 'call-120',
        direction: 'outbound',
        status: 'completed',
        duration_seconds: 120,
        created_at: '2026-12-01T14:20:00Z',
      }],
      failures: [],
    });
    expect(withCallback).toMatchObject({
      verdict: 'fulfilled',
      basis: 'hard_db_witness',
      record_type: 'call',
      record_id: 'call-120',
    });

    const moneyPromise = {
      ...baseCommitment,
      kind: 'other',
      sms_context: { ...baseCommitment.sms_context, basis: 'promise', money_answerable: true, fulfillment_policy: 'promise_records' },
    };
    const unpaidInvoice = evaluateHardDbProof(moneyPromise, {
      records: [{
        ref: 'invoice:inv-sent',
        type: 'invoice',
        id: 'inv-sent',
        status: 'sent',
        sent_at: '2026-12-01T14:25:00Z',
        created_at: '2026-12-01T14:25:00Z',
        property_id: 'prop-1',
      }],
      failures: [],
    });
    expect(unpaidInvoice.verdict).toBe('open');
  });

  test('recordHardProofShadow writes one deduped audit_log row <= 96 chars and never throws', async () => {
    const inserted = [];
    let existing = null;
    const conn = jest.fn((table) => {
      const chain = {
        where: jest.fn(() => chain),
        whereRaw: jest.fn(() => chain),
        first: jest.fn(async () => (table === 'audit_log' ? existing : null)),
        insert: jest.fn(async (row) => {
          inserted.push(row);
          return [1];
        }),
      };
      return chain;
    });

    const evidence = {
      records: [{
        ref: 'estimate:est-1',
        type: 'estimate',
        id: 'est-1',
        status: 'sent',
        sent_at: '2026-12-01T14:10:00Z',
        handed_off_at: '2026-12-01T14:10:05Z',
        created_at: '2026-12-01T14:10:00Z',
        property_id: 'prop-1',
      }],
      failures: [],
    };
    const now = new Date('2026-12-01T15:00:00Z');
    const wrote = await recordHardProofShadow(conn, {
      commitment: baseCommitment,
      evidence,
      opusVerdict: { verdict: 'fulfilled' },
      evidenceHash: 'hash-1',
      now,
    });
    expect(wrote).toBe(true);
    expect(HARD_PROOF_SHADOW_ACTION.length).toBeLessThanOrEqual(96);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].action).toBe(HARD_PROOF_SHADOW_ACTION);
    expect(inserted[0].metadata).toMatchObject({
      agreement: true,
      opus_closed_only: false,
      hard_closed_only: false,
      hard_proof_ref: 'estimate:est-1',
    });

    existing = { id: 'audit-1' };
    const skipped = await recordHardProofShadow(conn, {
      commitment: baseCommitment,
      evidence,
      opusVerdict: { verdict: 'fulfilled' },
      evidenceHash: 'hash-1',
      now,
    });
    expect(skipped).toBe(false);
    expect(inserted).toHaveLength(1);
  });
});
