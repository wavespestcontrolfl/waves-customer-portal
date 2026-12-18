'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const {
  ESTIMATE_SMS_TEMPLATE_TYPES,
  FAILED_SMS_STATUSES,
  resolveEstimateContactPhone,
  estimateReferenceCode,
} = require('../services/estimate-contact-phone');

function makeMockDb({ auditRows = [], smsLogRows = [], estimates = [], customers = [] } = {}) {
  return jest.fn((table) => {
    const state = {
      table,
      filters: {},
      inFilters: {},
      whereNullCols: new Set(),
      excludedStatuses: new Set(),
      allowedFromDigits: null,
      allowNullStatus: false,
      requireNotNullProvider: false,
    };

    const q = {
      join: () => q,
      modify: (fn) => {
        if (typeof fn === 'function') fn(q);
        return q;
      },
      whereRaw: (sql, bindings) => {
        if (String(sql).includes('from_phone') && Array.isArray(bindings) && Array.isArray(bindings[0])) {
          state.allowedFromDigits = new Set(bindings[0]);
        }
        return q;
      },
      where: (arg) => {
        if (typeof arg === 'function') {
          const sub = {
            whereNotIn: (_col, vals) => {
              vals.forEach((v) => state.excludedStatuses.add(v));
              return sub;
            },
            orWhereNull: () => {
              state.allowNullStatus = true;
              return sub;
            },
          };
          arg.call(sub, sub);
        } else if (arg && typeof arg === 'object') {
          Object.assign(state.filters, arg);
        }
        return q;
      },
      whereNull: (col) => {
        state.whereNullCols.add(col);
        return q;
      },
      whereNotNull: (col) => {
        if (col === 'mal.provider_message_id') state.requireNotNullProvider = true;
        return q;
      },
      whereIn: (col, vals) => {
        state.inFilters[col] = vals;
        return q;
      },
      orderBy: () => q,
      orderByRaw: () => q,
      select: async () => {
        if (table === 'estimates') {
          return estimates.filter((e) => {
            if (state.filters.estimate_group_id && e.estimate_group_id !== state.filters.estimate_group_id) return false;
            if (state.whereNullCols.has('archived_at') && e.archived_at != null) return false;
            return true;
          });
        }
        return [];
      },
      first: async (...cols) => {
        if (table === 'customers' && cols.length) state.selectedCustomerCols = cols;
        if (table === 'messaging_audit_log as mal') {
          const matches = auditRows
            .filter((mal) => {
              if (state.inFilters['mal.estimate_id'] && !state.inFilters['mal.estimate_id'].includes(String(mal.estimate_id))) return false;
              if (state.filters['mal.channel'] && mal.channel !== state.filters['mal.channel']) return false;
              if (state.requireNotNullProvider && !mal.provider_message_id) return false;
              return true;
            })
            .map((mal) => {
              const sl = smsLogRows.find((r) => r.twilio_sid && r.twilio_sid === mal.provider_message_id);
              return sl ? { mal, sl } : null;
            })
            .filter(Boolean)
            .filter(({ sl }) => {
              if (state.filters['sl.direction'] && sl.direction !== state.filters['sl.direction']) return false;
              if (state.inFilters['sl.message_type'] && !state.inFilters['sl.message_type'].includes(sl.message_type)) return false;
              if (sl.status != null && state.excludedStatuses.has(sl.status)) return false;
              if (sl.status == null && !state.allowNullStatus && state.excludedStatuses.size > 0) return false;
              if (state.allowedFromDigits && !state.allowedFromDigits.has(String(sl.from_phone || '').replace(/\D/g, ''))) return false;
              return true;
            })
            .sort((a, b) => new Date(b.mal.sent_at || b.sl.created_at) - new Date(a.mal.sent_at || a.sl.created_at));
          return matches[0] ? { from_phone: matches[0].sl.from_phone } : null;
        }
        if (table === 'sms_log') {
          const matches = smsLogRows
            .filter((sl) => {
              if (state.filters.twilio_sid && sl.twilio_sid !== state.filters.twilio_sid) return false;
              if (state.filters.direction && sl.direction !== state.filters.direction) return false;
              if (state.filters.customer_id && sl.customer_id !== state.filters.customer_id) return false;
              if (state.inFilters.message_type && !state.inFilters.message_type.includes(sl.message_type)) return false;
              if (sl.status != null && state.excludedStatuses.has(sl.status)) return false;
              if (sl.status == null && !state.allowNullStatus && state.excludedStatuses.size > 0) return false;
              if (state.allowedFromDigits && !state.allowedFromDigits.has(String(sl.from_phone || '').replace(/\D/g, ''))) return false;
              return true;
            })
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
          return matches[0] ? { from_phone: matches[0].from_phone } : null;
        }
        if (table === 'customers') {
          const found = customers.find((c) => c.id === state.filters.id);
          if (!found) return null;
          if (!state.selectedCustomerCols) return found;
          return Object.fromEntries(state.selectedCustomerCols.map((col) => [col, found[col]]));
        }
        return null;
      },
    };
    return q;
  });
}

describe('estimateReferenceCode', () => {
  test('prefers estimate_slug (EST-YYYY-NNNN) and falls back to short EST- id prefix for legacy rows', () => {
    expect(estimateReferenceCode({
      id: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
      estimate_slug: 'EST-2026-0042',
    })).toBe('EST-2026-0042');
    expect(estimateReferenceCode({
      id: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
      estimate_slug: null,
    })).toBe('EST-A1B2C3D4');
    expect(estimateReferenceCode('a1b2c3d4-e5f6-4789-abcd-ef0123456789')).toBe('EST-A1B2C3D4');
    expect(estimateReferenceCode('')).toBe('');
  });
});

describe('resolveEstimateContactPhone', () => {
  test('resolves each estimate to its own sending line when two estimates for the same customer came from different lines', async () => {
    const sarasota = TWILIO_NUMBERS.locations.sarasota.number;
    const venice = TWILIO_NUMBERS.locations.venice.number;
    const database = makeMockDb({
      auditRows: [
        { estimate_id: 'est-a', channel: 'sms', provider_message_id: 'SM-est-a', sent_at: '2026-12-01T15:00:00Z' },
        { estimate_id: 'est-b', channel: 'sms', provider_message_id: 'SM-est-b', sent_at: '2026-12-02T15:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-est-a', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: sarasota, created_at: '2026-12-01T15:00:00Z' },
        { twilio_sid: 'SM-est-b', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: venice, created_at: '2026-12-02T15:00:00Z' },
      ],
    });

    const outA = await resolveEstimateContactPhone({ id: 'est-a', customer_id: 'cust-1' }, { database });
    const outB = await resolveEstimateContactPhone({ id: 'est-b', customer_id: 'cust-1' }, { database });
    expect(outA).toEqual({ smsPhone: sarasota, smsPhoneDisplay: '(941) 297-2606' });
    expect(outB).toEqual({ smsPhone: venice, smsPhoneDisplay: '(941) 297-3337' });
  });

  test('filters out non-delivery estimate texts (e.g. extension confirmations) so they never displace the sending line', async () => {
    const sarasota = TWILIO_NUMBERS.locations.sarasota.number;
    const venice = TWILIO_NUMBERS.locations.venice.number;
    expect(ESTIMATE_SMS_TEMPLATE_TYPES).toEqual(['estimate_sent', 'estimate_updated', 'estimate_sent_move', 'estimate_sent_yard_finding', 'estimate_sent_yard_finding_photo']);

    const database = makeMockDb({
      auditRows: [
        { estimate_id: 'est-ext', channel: 'sms', provider_message_id: 'SM-orig', sent_at: '2026-12-01T10:00:00Z' },
        { estimate_id: 'est-ext', channel: 'sms', provider_message_id: 'SM-ext', sent_at: '2026-12-02T10:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-orig', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: sarasota, created_at: '2026-12-01T10:00:00Z' },
        { twilio_sid: 'SM-ext', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_extension_confirmation', status: 'delivered', from_phone: venice, created_at: '2026-12-02T10:00:00Z' },
      ],
    });

    const out = await resolveEstimateContactPhone({ id: 'est-ext', customer_id: 'cust-1' }, { database });
    expect(out).toEqual({ smsPhone: sarasota, smsPhoneDisplay: '(941) 297-2606' });
  });

  test('resolves a lead-only grouped estimate sibling even when the anchor estimate was archived', async () => {
    const parrish = TWILIO_NUMBERS.locations.parrish.number;
    const database = makeMockDb({
      estimates: [
        { id: 'est-anchor', estimate_group_id: 'grp-9', archived_at: '2026-12-03T01:00:00Z' },
        { id: 'est-sibling', estimate_group_id: 'grp-9', archived_at: null },
      ],
      auditRows: [
        { estimate_id: 'est-anchor', channel: 'sms', provider_message_id: 'SM-grp-1', sent_at: '2026-12-02T12:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-grp-1', customer_id: null, direction: 'outbound', message_type: 'estimate_sent', status: 'sent', from_phone: parrish, created_at: '2026-12-02T12:00:00Z' },
      ],
    });

    const out = await resolveEstimateContactPhone(
      { id: 'est-sibling', customer_id: null, estimate_group_id: 'grp-9' },
      { database },
    );
    expect(out).toEqual({ smsPhone: parrish, smsPhoneDisplay: '(941) 297-2817' });
  });

  test('excludes undelivered and failed texts in estimate-audit lookup and does not pull another estimate SMS', async () => {
    const sarasota = TWILIO_NUMBERS.locations.sarasota.number;
    const venice = TWILIO_NUMBERS.locations.venice.number;
    expect(FAILED_SMS_STATUSES).toEqual(expect.arrayContaining(['failed', 'undelivered']));

    const auditDb = makeMockDb({
      auditRows: [
        { estimate_id: 'est-u1', channel: 'sms', provider_message_id: 'SM-ok', sent_at: '2026-12-01T10:00:00Z' },
        { estimate_id: 'est-u1', channel: 'sms', provider_message_id: 'SM-undeliv', sent_at: '2026-12-02T10:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-ok', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: sarasota, created_at: '2026-12-01T10:00:00Z' },
        { twilio_sid: 'SM-undeliv', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_updated', status: 'undelivered', from_phone: venice, created_at: '2026-12-02T10:00:00Z' },
      ],
    });
    const out1 = await resolveEstimateContactPhone({ id: 'est-u1', customer_id: 'cust-1' }, { database: auditDb });
    expect(out1).toEqual({ smsPhone: sarasota, smsPhoneDisplay: '(941) 297-2606' });

    // Without an audit record for this estimate, another quote's SMS must not hijack it;
    // falls through to the customer's staff-selected home line (selecting home_line_source).
    const { addressKey } = require('../services/customer-property-address-keys');
    const unmappedCustomer = {
      id: 'cust-2',
      address_line1: '999 Unmapped Rural Rd',
      address_line2: '',
      city: '',
      zip: '',
      latitude: null,
      longitude: null,
      home_line_location_id: 'venice',
      home_line_source: 'staff',
    };
    unmappedCustomer.home_line_address_key = addressKey(unmappedCustomer);
    const customerDb = makeMockDb({
      auditRows: [
        { estimate_id: 'est-other', channel: 'sms', provider_message_id: 'SM-other', sent_at: '2026-12-02T10:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-other', customer_id: 'cust-2', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: sarasota, created_at: '2026-12-02T10:00:00Z' },
      ],
      customers: [unmappedCustomer],
    });
    const prevGate = process.env.GATE_HOME_LINE;
    process.env.GATE_HOME_LINE = 'true';
    try {
      const out2 = await resolveEstimateContactPhone({ id: 'est-no-audit', customer_id: 'cust-2' }, { database: customerDb });
      expect(out2).toEqual({ smsPhone: venice, smsPhoneDisplay: '(941) 297-3337' });
    } finally {
      if (prevGate === undefined) delete process.env.GATE_HOME_LINE;
      else process.env.GATE_HOME_LINE = prevGate;
    }
  });

  test('ignores non-office/spoke/website-only lines and falls back cleanly to main line', async () => {
    const database = makeMockDb({
      auditRows: [
        { estimate_id: 'est-web', channel: 'sms', provider_message_id: 'SM-web', sent_at: '2026-12-02T12:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-web', customer_id: null, direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: '+19412542617', created_at: '2026-12-02T12:00:00Z' },
      ],
    });

    const out = await resolveEstimateContactPhone({ id: 'est-web', customer_id: null }, { database });
    expect(out).toEqual({
      smsPhone: TWILIO_NUMBERS.mainLine.number,
      smsPhoneDisplay: '(941) 297-5749',
    });
  });

  test('does not let a newer send from an excluded line hide an earlier eligible office send', async () => {
    const sarasota = TWILIO_NUMBERS.locations.sarasota.number;
    const auditDb = makeMockDb({
      auditRows: [
        { estimate_id: 'est-mixed', channel: 'sms', provider_message_id: 'SM-office', sent_at: '2026-12-01T10:00:00Z' },
        { estimate_id: 'est-mixed', channel: 'sms', provider_message_id: 'SM-web-later', sent_at: '2026-12-02T10:00:00Z' },
      ],
      smsLogRows: [
        { twilio_sid: 'SM-office', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_sent', status: 'delivered', from_phone: sarasota, created_at: '2026-12-01T10:00:00Z' },
        { twilio_sid: 'SM-web-later', customer_id: 'cust-1', direction: 'outbound', message_type: 'estimate_updated', status: 'delivered', from_phone: '+19412542617', created_at: '2026-12-02T10:00:00Z' },
      ],
    });
    const outAudit = await resolveEstimateContactPhone({ id: 'est-mixed', customer_id: 'cust-1' }, { database: auditDb });
    expect(outAudit).toEqual({ smsPhone: sarasota, smsPhoneDisplay: '(941) 297-2606' });
  });

  test('falls back to customer home line when the audit query throws', async () => {
    const venice = TWILIO_NUMBERS.locations.venice.number;
    const { addressKey } = require('../services/customer-property-address-keys');
    const cust = {
      id: 'cust-fallback',
      address_line1: '500 Venice Ave',
      address_line2: '',
      city: 'Venice',
      zip: '34285',
      latitude: null,
      longitude: null,
      home_line_location_id: 'venice',
      home_line_source: 'staff',
    };
    cust.home_line_address_key = addressKey(cust);
    const throwingAuditDb = jest.fn((table) => {
      if (table === 'messaging_audit_log as mal') {
        throw new Error('temporary audit query timeout');
      }
      return makeMockDb({ customers: [cust] })(table);
    });
    const prevGate = process.env.GATE_HOME_LINE;
    process.env.GATE_HOME_LINE = 'true';
    try {
      const out = await resolveEstimateContactPhone({ id: 'est-err', customer_id: 'cust-fallback' }, { database: throwingAuditDb });
    expect(out).toEqual({ smsPhone: venice, smsPhoneDisplay: '(941) 297-3337' });
    } finally {
      if (prevGate === undefined) delete process.env.GATE_HOME_LINE;
      else process.env.GATE_HOME_LINE = prevGate;
    }
  });

  test('resolves website instant-quote SMS sender via websiteLinkText.providerMessageId receipt', async () => {
    const bradenton = TWILIO_NUMBERS.locations.bradenton.number;
    const { recordWebsiteLinkTexted } = require('../services/website-quote-publication');
    let storedReceipt = null;
    const fakeConn = (table) => {
      if (table !== 'estimates') throw new Error(`unexpected table ${table}`);
      const q = {
        where: () => q,
        whereRaw: () => q,
        update: async (patch) => {
          storedReceipt = JSON.parse(patch.estimate_data.bindings[0]);
          return 1;
        },
      };
      return q;
    };
    fakeConn.raw = (sql, bindings) => ({ sql, bindings });

    const recorded = await recordWebsiteLinkTexted('est-web-quote', {
      result: {
        sent: true,
        deliveryOutcome: 'accepted',
        sentAt: '2026-12-03T18:00:00.000Z',
        providerMessageId: 'SM-web-quote-1',
        sentBody: 'Your quote is ready: portal.wavespestcontrol.com/estimate/abc123',
      },
      url: 'https://portal.wavespestcontrol.com/estimate/abc123',
      conn: fakeConn,
    });
    expect(recorded).toBe(true);
    expect(storedReceipt).toEqual({
      at: '2026-12-03T18:00:00.000Z',
      providerMessageId: 'SM-web-quote-1',
    });

    const database = makeMockDb({
      auditRows: [],
      smsLogRows: [
        {
          twilio_sid: 'SM-web-quote-1',
          customer_id: null,
          direction: 'outbound',
          message_type: 'auto_reply',
          status: 'delivered',
          from_phone: bradenton,
          created_at: '2026-12-03T18:00:00.000Z',
        },
      ],
    });
    const out = await resolveEstimateContactPhone(
      { id: 'est-web-quote', customer_id: null, estimate_data: { websiteLinkText: storedReceipt } },
      { database },
    );
    expect(out).toEqual({ smsPhone: bradenton, smsPhoneDisplay: '(941) 318-7612' });
  });
});
