'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../utils/recruiting-thread-scope', () => ({ isRecruitingPhone: jest.fn(async () => false) }));
jest.mock('../services/customer-knowledge-bridge', () => ({ searchCustomerSafeKnowledge: jest.fn(async () => ({ items: [], block: 'KNOWLEDGE: SWFL ant non-repellent facts.' })) }));
jest.mock('../services/email/email-draft-parity', () => ({
  resolveCachedCustomerPin: jest.fn(async () => null),
  formatAvailableArrivalWindows: jest.fn(() => []),
  resolveOpenTimesServiceKey: jest.fn(async () => ''),
}));
jest.mock('../services/sms-label-facts', () => ({
  readLastVisitLabelFacts: jest.fn(async () => null),
  renderLabelFactsSection: jest.fn(() => ''),
  askedLabelKinds: jest.fn(() => []),
}));
jest.mock('../services/sms-shadow-drafter', () => ({
  EXEMPLAR_INJECTION_RE: /ignore\s+previous\s+instructions/i,
  hasBannedCustomerCopy: jest.fn((t) => /\b(?:pet-?safe|epa-approved)\b/i.test(String(t || ''))),
}));

const ContextAggregator = require('../services/context-aggregator');
const labelFactsLib = require('../services/sms-label-facts');
const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
const { resolveBillingLane } = require('../services/billing-lane');
const { sentencesFromFactsBlock } = require('../services/payment-status-contract');
const {
  buildRichSmsContext,
  classifyActiveLine,
  redactUntrustedText,
  buildEtCalendar,
  shapeEstimateSummary,
} = require('../services/sms-rich-context');

function makeChain(result) {
  const q = {};
  const methods = [
    'where', 'whereNull', 'whereNotNull', 'whereIn', 'whereRaw', 'andWhere', 'orWhere', 'orWhereRaw',
    'orWhereIn', 'orWhereNull', 'orWhereNotNull', 'orWhereNotIn', 'whereNot', 'orderBy', 'limit', 'select', 'modify',
  ];
  for (const m of methods) {
    q[m] = jest.fn((arg) => {
      if (typeof arg === 'function') arg.call(q);
      return q;
    });
  }
  q.first = jest.fn(async () => (Array.isArray(result) ? (result[0] || null) : result));
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

describe('sms-rich-context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    isRecruitingPhone.mockResolvedValue(false);
  });

  test('classifyActiveLine allows hub/main/office/GBP/paid lines and blocks spoke & AI lines', () => {
    expect(classifyActiveLine('+19412975749').eligible).toBe(true);
    expect(classifyActiveLine('+19414910407').eligible).toBe(true);
    expect(classifyActiveLine('+19412972606').eligible).toBe(true);
    expect(classifyActiveLine('+19412691697').eligible).toBe(true);
    expect(classifyActiveLine('+19412542617').eligible).toBe(true);
    expect(classifyActiveLine('+19412838194')).toMatchObject({ eligible: false, code: 'SPOKE_LINE_HELD' });
    expect(classifyActiveLine('+18559260203')).toMatchObject({ eligible: false, code: 'LINE_NOT_ELIGIBLE' });
  });

  test('rejects Waves-owned business numbers as contact phone before querying records', async () => {
    const mockDb = jest.fn(() => makeChain([]));
    const ctx = await buildRichSmsContext({ phone: '+19412975749', db: mockDb });
    expect(ctx).toMatchObject({ blocked: true, code: 'OWN_BUSINESS_NUMBER' });
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('redactUntrustedText strips access codes, credit cards, SSNs, and URLs', () => {
    const dirty = 'Gate code 4829, card 4111-2222-3333-4444, SSN 123-45-6789, see https://portal.wavespestcontrol.com/l/secret';
    const clean = redactUntrustedText(dirty, 400);
    expect(clean).not.toContain('4829');
    expect(clean).not.toContain('4111-2222-3333-4444');
    expect(clean).not.toContain('123-45-6789');
    expect(clean).not.toContain('portal.wavespestcontrol.com');
    expect(clean).toContain('[card redacted]');
    expect(clean).toContain('(link omitted)');
  });

  test('shapeEstimateSummary withholds draft, recurring monthly averages, and expired sent quotes', () => {
    const now = new Date('2026-12-08T01:00:00Z');
    const draft = shapeEstimateSummary({ id: 'e1', estimate_slug: 'EST-2026-9001', status: 'draft', monthly_total: 37, onetime_total: 185, service_interest: 'Pest' }, now);
    expect(draft.priceAllowed).toBe(false);
    expect(draft.onetimeTotal).toBeNull();

    const expired = shapeEstimateSummary({ id: 'e2', estimate_slug: 'EST-2026-9002', status: 'sent', monthly_total: 0, onetime_total: 185, expires_at: '2026-12-01T00:00:00Z', service_interest: 'Ants' }, now);
    expect(expired.status).toBe('expired');
    expect(expired.priceAllowed).toBe(false);

    const sentRecurring = shapeEstimateSummary({ id: 'e3', estimate_slug: 'EST-2026-9003', status: 'sent', monthly_total: 45, onetime_total: 185, expires_at: '2026-12-20T00:00:00Z', service_interest: 'Pest' }, now);
    expect(sentRecurring.priceAllowed).toBe(true);
    expect(sentRecurring.onetimeTotal).toBeNull();

    const sentOneTime = shapeEstimateSummary({ id: 'e4', estimate_slug: 'EST-2026-9004', status: 'sent', monthly_total: 0, onetime_total: 185, expires_at: '2026-12-20T00:00:00Z', service_interest: 'Ant treatment' }, now);
    expect(sentOneTime.priceAllowed).toBe(true);
    expect(sentOneTime.onetimeTotal).toBe(185);
  });

  test('buildEtCalendar renders 7 ET days with Today and Tomorrow labels', () => {
    const cal = buildEtCalendar(new Date('2026-12-08T01:30:00Z'));
    expect(cal).toContain('Today: Mon, Dec 7 (2026-12-07)');
    expect(cal).toContain('Tomorrow: Tue, Dec 8 (2026-12-08)');
    expect(cal.split(' | ')).toHaveLength(7);
  });

  test('matches complete normalized phone identities so international numbers never suffix-collide with US accounts', async () => {
    const seenBindings = [];
    const mockDb = jest.fn(() => {
      const q = makeChain([]);
      const origRaw = q.whereRaw;
      q.whereRaw = jest.fn((sql, bindings) => { if (bindings) seenBindings.push(...bindings); return origRaw(sql, bindings); });
      return q;
    });
    await buildRichSmsContext({ phone: '+449415550123', db: mockDb });
    expect(seenBindings).toContain('449415550123');
    expect(seenBindings).not.toContain('9415550123');
  });

  test('refuses spoke-brand line derived server-side from latest thread sms_log', async () => {
    const mockDb = jest.fn((table) => (table === 'sms_log'
      ? makeChain({ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412838194' })
      : makeChain([])));
    const ctx = await buildRichSmsContext({ phone: '+19415550142', db: mockDb });
    expect(ctx).toMatchObject({ blocked: true, code: 'SPOKE_LINE_HELD' });
  });

  test('fails closed on recruiting threads and on recruiting lookup error (passes dbi)', async () => {
    const mockDb = jest.fn(() => makeChain([]));
    isRecruitingPhone.mockResolvedValueOnce(true);
    expect(await buildRichSmsContext({ phone: '+19415550199', db: mockDb })).toMatchObject({ blocked: true, code: 'RECRUITING_THREAD' });
    expect(isRecruitingPhone).toHaveBeenCalledWith('+19415550199', mockDb);

    isRecruitingPhone.mockRejectedValueOnce(new Error('db timeout'));
    expect(await buildRichSmsContext({ phone: '+19415550199', db: mockDb })).toMatchObject({ blocked: true, code: 'RECRUITING_CHECK_FAILED' });
  });

  test('applies selectedCustomerId in SQL without 5-row cap and rejects mismatched selection', async () => {
    const custWhereArgs = [];
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') return makeChain({ direction: 'inbound', from_phone: '+19415550120', to_phone: '+19412975749' });
      if (table === 'customers') {
        const q = makeChain([]);
        const origWhere = q.where;
        q.where = jest.fn((...a) => { custWhereArgs.push(a); return origWhere(...a); });
        return q;
      }
      return makeChain([]);
    });
    const ctx = await buildRichSmsContext({ phone: '+19415550120', customerId: 'c-requested', db: mockDb });
    expect(ctx).toMatchObject({ blocked: true, code: 'CUSTOMER_MISMATCH' });
    expect(custWhereArgs).toContainEqual(['id', 'c-requested']);
  });

  test('flags ambiguous shared phone and omits personal account facts when no customerId picked', async () => {
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') return makeChain({ direction: 'inbound', from_phone: '+19415550100', to_phone: '+19412975749' });
      if (table === 'customers') return makeChain([{ id: 'c-1', first_name: 'Alice', phone: '+19415550100' }, { id: 'c-2', first_name: 'Bob', phone: '+19415550100' }]);
      return makeChain([]);
    });
    const ctx = await buildRichSmsContext({ phone: '+19415550100', db: mockDb });
    expect(ctx.ambiguousSharedPhone).toBe(true);
    expect(ctx.sourcesUsed).toEqual(['calendar', 'company_facts']);
  });

  test('withholds all property, visit, billing, and holder email details for service contacts on multi-property accounts', async () => {
    const spyCtx = jest.spyOn(ContextAggregator, 'getContextForCustomer').mockResolvedValueOnce({
      customer: { id: 'c1', name: 'Owner Name', tier: 'Gold', city: 'Sarasota' },
      upcomingServices: [{ type: 'Quarterly Pest Control', date: '2026-12-10', window: '10:00 AM - 12:00 PM', tech: 'Adam' }],
      serviceHistory: [{ type: 'Quarterly Pest Control', date: '2026-09-10', notes: 'Other property note' }],
      billing: { outstandingBalance: 250, openInvoices: [{ id: 'inv1', status: 'overdue', total: 250 }], recentPayments: [] },
      recentCalls: [{ date: '2026-12-05', summary: 'Owner called about autopay.' }],
      visitLoops: { promisesOwed: [] },
    });
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        return smsCall === 1
          ? makeChain({ direction: 'inbound', from_phone: '+19415550188', to_phone: '+19412975749' })
          : makeChain([{ id: 's1', direction: 'inbound', message_body: 'What time is the tech coming?', created_at: '2026-12-08T01:00:00Z' }]);
      }
      if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Owner', last_name: 'Name', phone: '+19415550101', service_contact_phone: '+19415550188', active: true }]);
      if (table === 'customer_properties') return makeChain([{ id: 'p1', label: 'Home A', address_line1: '100 Main St', city: 'Sarasota' }, { id: 'p2', label: 'Rental B', address_line1: '200 Oak Ave', city: 'Venice' }]);
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550188', db: mockDb });
    expect(ctx.identity.phoneRole).toBe('service_contact');
    expect(ctx.factsBlock).toContain('multi-property account');
    expect(ctx.factsBlock).not.toContain('100 Main St');
    expect(ctx.factsBlock).not.toContain('Quarterly Pest Control');
    expect(ctx.factsBlock).not.toContain('$250');
    expect(labelFactsLib.readLastVisitLabelFacts).not.toHaveBeenCalled();
    spyCtx.mockRestore();
  });

  test('verifies email participant, excludes failed SMS & spam/job calls, and renders exact estimate lifecycle labels', async () => {
    let smsCall = 0;
    const smsNotInArgs = [];
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        if (smsCall === 1) return makeChain({ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19414910407' });
        const q = makeChain([{ id: 's1', direction: 'inbound', message_body: 'Ants in Sarasota', created_at: '2026-12-08T01:31:00Z' }]);
        q.orWhereNotIn = jest.fn((col, vals) => { smsNotInArgs.push([col, vals]); return q; });
        return q;
      }
      if (table === 'customers') return makeChain([]);
      if (table === 'call_log') {
        return makeChain([
          { id: 'cl-spam', direction: 'inbound', processing_status: 'spam', call_summary: 'Robocall warranty scam', created_at: '2026-12-08T01:30:55Z' },
          { id: 'cl-job', direction: 'inbound', call_summary: 'Applying for tech job', v2_extraction_status: 'valid', ai_extraction_enriched: { call_nature: 'job_applicant' }, created_at: '2026-12-08T01:30:52Z' },
          { id: 'cl3', direction: 'inbound', status: 'completed', call_outcome: 'completed', call_summary: null, transcription: 'Looking for ant service', created_at: '2026-12-08T01:30:50Z' },
        ]);
      }
      if (table === 'leads') return makeChain([{ id: 'l1', email: 'lead@example.com', status: 'contacted', service_interest: 'ant control', city: 'Sarasota', first_contact_channel: 'gbp', estimate_id: 'e1' }]);
      if (table === 'estimates') {
        return makeChain([
          { id: 'e1', estimate_slug: 'EST-2026-9001', status: 'draft', service_interest: 'Pest', monthly_total: 37, onetime_total: 0 },
          { id: 'e2', estimate_slug: 'EST-2026-9002', status: 'accepted', service_interest: 'Lawn', monthly_total: 55, onetime_total: 0 },
        ]);
      }
      if (table === 'emails') {
        return makeChain([
          { id: 'em-bad', from_address: 'stranger@other.com', to_address: 'contact@wavespestcontrol.com', subject: 'Third-party leak', body_text: 'Should be excluded', label_ids: [], received_at: '2026-12-08T01:25:00Z' },
          { id: 'em-ok', from_address: 'Lead <lead@example.com>', to_address: 'contact@wavespestcontrol.com', subject: 'New home question', body_text: 'Closing Wed at 10 AM', label_ids: [], received_at: '2026-12-08T01:20:00Z' },
        ]);
      }
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550142', db: mockDb, now: new Date('2026-12-08T01:49:00Z') });
    expect(smsNotInArgs).toContainEqual(['status', ['failed', 'undelivered', 'canceled']]);
    expect(ctx.factsBlock).not.toContain('Should be excluded');
    expect(ctx.factsBlock).toContain('Closing Wed at 10 AM');
    expect(ctx.factsBlock).not.toContain('Robocall warranty scam');
    expect(ctx.factsBlock).not.toContain('Applying for tech job');
    expect(ctx.factsBlock).toContain('EST-2026-9001 [draft] services=[Pest] (DRAFT — do NOT state any dollar price)');
    expect(ctx.factsBlock).toContain('EST-2026-9002 [accepted] services=[Lawn] (historical — do NOT quote prices)');
  });

  test('excludes recruiting calls from customer context, derives balance note from payment contract, and resolves inbound SMS before label facts', async () => {
    const spyCtx = jest.spyOn(ContextAggregator, 'getContextForCustomer').mockImplementationOnce(async (cust) => {
      expect(resolveBillingLane(cust).mode).toBe('monthly_membership');
      return {
        customer: { id: 'c1', name: 'Jane Doe', tier: 'Gold', city: 'Sarasota' },
        upcomingServices: [{ type: 'Quarterly Pest Control', date: '2026-12-10', window: '10:00 AM - 12:00 PM', tech: 'Adam' }],
        serviceHistory: [],
        // Active payment plan suppresses balance sentence -> ownerContext MUST NOT show raw outstandingBalance
        billing: { outstandingBalance: 130, hasActivePaymentPlan: true, openInvoices: [{ id: 'inv1', invoice_number: 'WPC-100', status: 'overdue', total: 130, amount_due: 130, due_date: '2026-12-01' }], recentPayments: [] },
        recentCalls: [
          { date: '2026-12-06', summary: 'Applied for technician role', enriched_nature: 'job_applicant' },
          { date: '2026-12-05', summary: 'Asked about mosquito add-on.' },
        ],
        visitLoops: { promisesOwed: [] },
      };
    });
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        return smsCall === 1
          ? makeChain({ direction: 'inbound', from_phone: '+19415550123', to_phone: '+19412975749' })
          : makeChain([{ id: 's1', direction: 'inbound', message_body: 'Is the product okay for my dog after rain?', created_at: '2026-12-08T01:00:00Z' }]);
      }
      if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com', city: 'Sarasota', phone: '+19415550123', billing_mode: 'monthly_membership', monthly_rate: 49, waveguard_tier: 'Gold', reservice_token: 'SECRET-TOKEN', active: true }]);
      if (table === 'emails') return makeChain([{ id: 'em1', from_address: 'jane@example.com', to_address: 'contact@wavespestcontrol.com', subject: 'Invoice question', body_text: 'Can I pay Friday?', label_ids: [], received_at: '2026-12-07T15:00:00Z' }]);
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550123', db: mockDb });
    expect(JSON.stringify(ctx)).not.toContain('SECRET-TOKEN');
    expect(ctx.factsBlock).not.toContain('Applied for technician role');
    expect(ctx.factsBlock).toContain('Asked about mosquito add-on.');
    expect(ctx.factsBlock).toContain('\nBILLING:\n');
    expect(ctx.ownerContext.join(' ')).not.toContain('$130');
    expect(sentencesFromFactsBlock(ctx.factsBlock)).toEqual([]);
    expect(labelFactsLib.readLastVisitLabelFacts).toHaveBeenCalledWith({
      customerId: 'c1', conn: mockDb, inbound: 'Is the product okay for my dog after rain?',
    });
    spyCtx.mockRestore();
  });
});
