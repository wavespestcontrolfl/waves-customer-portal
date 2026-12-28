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
  labelFactsForInbound: jest.fn((lf) => lf),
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
  extractEstimateServiceNames,
} = require('../services/sms-rich-context');

function makeChain(result) {
  const q = {};
  const methods = [
    'leftJoin', 'where', 'whereNull', 'whereNotNull', 'whereIn', 'whereRaw', 'andWhere', 'orWhere', 'orWhereRaw',
    'orWhereIn', 'orWhereNull', 'orWhereNotNull', 'orWhereNotIn', 'orWhereNot', 'whereNot', 'orderBy', 'limit', 'offset', 'select', 'modify',
  ];
  for (const m of methods) {
    q[m] = jest.fn((arg) => {
      if (typeof arg === 'function') arg.call(q, q);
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
    labelFactsLib.labelFactsForInbound.mockImplementation((lf) => lf);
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

  test('rejects Waves-owned business numbers in both E.164 and formatted domestic forms', async () => {
    const mockDb = jest.fn(() => makeChain([]));
    expect(await buildRichSmsContext({ phone: '+19412975749', db: mockDb })).toMatchObject({ blocked: true, code: 'OWN_BUSINESS_NUMBER' });
    expect(await buildRichSmsContext({ phone: '(941) 297-5749', db: mockDb })).toMatchObject({ blocked: true, code: 'OWN_BUSINESS_NUMBER' });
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

  test('extractEstimateServiceNames reads stored recurring.services and commercial engineResult.lineItems formats', () => {
    const multi = extractEstimateServiceNames({
      service_interest: 'General inquiry',
      estimate_data: {
        result: { recurring: { services: [{ service: 'pest', mo: 37 }, { service: 'mosquito', mo: 49 }] } },
      },
    });
    expect(multi.join(' ').toLowerCase()).toContain('pest');
    expect(multi.join(' ').toLowerCase()).toContain('mosquito');

    const comm = extractEstimateServiceNames({
      estimate_data: {
        engineResult: { lineItems: [{ service: 'commercial_rodent_bait', monthly: 120 }] },
      },
    });
    expect(comm.join(' ').toLowerCase()).toContain('rodent');
  });

  test('shapeEstimateSummary withholds draft, recurring monthly averages, and expired sent quotes', () => {
    const now = new Date('2026-12-08T01:00:00Z');
    const draft = shapeEstimateSummary({ id: 'e1', estimate_slug: 'EST-2026-9001', status: 'draft', monthly_total: 37, onetime_total: 185, service_interest: 'Pest' }, now);
    expect(draft.priceAllowed).toBe(false);
    expect(draft.onetimeTotal).toBeNull();

    const expired = shapeEstimateSummary({ id: 'e2', estimate_slug: 'EST-2026-9002', status: 'sent', monthly_total: 0, onetime_total: 185, expires_at: '2026-12-01T00:00:00Z', service_interest: 'Ants' }, now);
    expect(expired.status).toBe('expired');
    expect(expired.priceAllowed).toBe(false);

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

  test('prevents equal-length 10-digit international vs US phone identity collisions in BOTH directions', async () => {
    const mockDbIntl = jest.fn((table) => {
      if (table === 'customers') return makeChain([{ id: 'c-us', first_name: 'US', phone: '5212345678', active: true }]);
      return makeChain([]);
    });
    const intlCtx = await buildRichSmsContext({ phone: '+5212345678', fromNumber: '+19412975749', db: mockDbIntl });
    expect(intlCtx.identity.status).toBe('lead');
    expect(intlCtx.identity.customerId).toBeNull();

    const mockDbUs = jest.fn((table) => {
      if (table === 'customers') return makeChain([{ id: 'c-intl', first_name: 'Intl', phone: '+5212345678', active: true }]);
      return makeChain([]);
    });
    const usCtx = await buildRichSmsContext({ phone: '5212345678', fromNumber: '+19412975749', db: mockDbUs });
    expect(usCtx.identity.status).toBe('lead');
    expect(usCtx.identity.customerId).toBeNull();
  });

  test('refuses spoke-brand line derived server-side from confirmed sent/delivered sms_log and blocks ambiguous multi-line threads without messageId', async () => {
    const statusInFilters = [];
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        const q = makeChain([{ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412838194' }]);
        q.orWhereIn = jest.fn((col, vals) => { statusInFilters.push([col, vals]); return q; });
        return q;
      }
      return makeChain([]);
    });
    const ctx = await buildRichSmsContext({ phone: '+19415550142', db: mockDb });
    expect(ctx).toMatchObject({ blocked: true, code: 'SPOKE_LINE_HELD' });
    expect(statusInFilters).toContainEqual(['status', ['sent', 'delivered', 'read']]);

    // Multi-line history (hub + spoke) without messageId MUST block as ambiguous
    const multiLineDb = jest.fn((table) => (table === 'sms_log'
      ? makeChain([
        { direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412975749' },
        { direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412838194' },
      ])
      : makeChain([])));
    expect(await buildRichSmsContext({ phone: '+19415550142', db: multiLineDb })).toMatchObject({ blocked: true, code: 'LINE_AMBIGUOUS' });

    // Explicit messageId resolving to a spoke message MUST block even if another hub line exists
    const byMsgDb = jest.fn((table) => (table === 'sms_log'
      ? makeChain({ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412838194' })
      : makeChain([])));
    expect(await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-spoke', db: byMsgDb })).toMatchObject({ blocked: true, code: 'SPOKE_LINE_HELD' });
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
      if (table === 'sms_log') return makeChain([{ direction: 'inbound', from_phone: '+19415550120', to_phone: '+19412975749' }]);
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
          ? makeChain([{ direction: 'inbound', from_phone: '+19415550188', to_phone: '+19412975749' }])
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
    expect(labelFactsLib.readLastVisitLabelFacts).not.toHaveBeenCalled();
    spyCtx.mockRestore();
  });

  test('verifies email participant, requires outbound SMS delivery evidence, excludes spam/job calls, and renders exact estimate lifecycle labels', async () => {
    let smsCall = 0;
    const smsInFilters = [];
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        if (smsCall === 1) return makeChain([{ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19414910407' }]);
        const q = makeChain([{ id: 's1', direction: 'inbound', message_body: 'Ants in Sarasota', created_at: '2026-12-08T01:31:00Z' }]);
        q.orWhereIn = jest.fn((col, vals) => { smsInFilters.push([col, vals]); return q; });
        return q;
      }
      if (table === 'customers') return makeChain([]);
      if (table === 'call_log') {
        return makeChain([
          { id: 'cl-spam', direction: 'inbound', processing_status: 'spam', call_summary: 'Robocall warranty scam', created_at: '2026-12-08T01:30:55Z' },
          { id: 'cl-job', direction: 'inbound', call_summary: 'Neutral summary', v2_extraction_status: 'valid', ai_extraction_enriched: { call_nature: 'job_applicant' }, created_at: '2026-12-08T01:30:52Z' },
          { id: 'cl3', direction: 'inbound', status: 'completed', call_outcome: 'completed', call_summary: null, transcription: `${'Looking for ant service. '.repeat(60)}My dog had a rash after treatment.`, created_at: '2026-12-08T01:30:50Z' },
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
          { id: 'em-hold', from_address: 'Lead <lead@example.com>', to_address: 'contact@wavespestcontrol.com', subject: 'Follow up', body_text: 'You said it was pet-safe but my dog got a rash', label_ids: [], received_at: '2026-12-08T01:15:00Z' },
        ]);
      }
      if (table === 'email_messages') {
        return makeChain([
          { id: 'tx-other', template_key: 'estimate_sent', recipient_email_snapshot: 'someone-else@other.com', subject_snapshot: 'Other person quote', status: 'delivered', sent_at: '2026-12-08T01:22:00Z' },
          { id: 'tx-ok', template_key: 'estimate_sent', recipient_email_snapshot: 'lead@example.com', subject_snapshot: 'Your Waves Estimate', status: 'delivered', sent_at: '2026-12-08T01:21:00Z' },
        ]);
      }
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550142', db: mockDb, now: new Date('2026-12-08T01:49:00Z') });
    expect(smsInFilters).toContainEqual(['status', ['sent', 'delivered', 'read']]);
    expect(ctx.factsBlock).toContain('not a current Waves customer');
    expect(ctx.factsBlock).toContain('We already have their phone number');
    expect(ctx.factsBlock).toContain('Email on file: yes.');
    expect(ctx.ownerContext).toContain('Not a current customer (no active account has this number).');
    expect(ctx.factsBlock).not.toContain('Should be excluded');
    expect(ctx.factsBlock).not.toContain('Other person quote');
    expect(ctx.factsBlock).toContain('Your Waves Estimate');
    expect(ctx.factsBlock).toContain('Closing Wed at 10 AM');
    expect(ctx.factsBlock).not.toContain('pet-safe');
    expect(ctx.crossChannelHoldTexts.join(' ')).toContain('my dog got a rash');
    expect(ctx.crossChannelHoldTexts.join(' ')).toContain('My dog had a rash after treatment');
    expect(ctx.factsBlock).not.toContain('Neutral summary');
    expect(ctx.factsBlock).toContain('EST-2026-9001 [draft] services=[Pest Control] (DRAFT — do NOT state any dollar price)');
    expect(ctx.factsBlock).toContain('EST-2026-9002 [accepted] services=[Lawn Care] (historical — do NOT quote prices)');
  });

  test('excludes recentCalls[].nature=job_applicant, scopes label facts via labelFactsForInbound, and obeys payment contract', async () => {
    labelFactsLib.readLastVisitLabelFacts.mockResolvedValueOnce({ serviceDate: '2026-12-01', products: [] });
    labelFactsLib.labelFactsForInbound.mockReturnValueOnce(null);
    const spyCtx = jest.spyOn(ContextAggregator, 'getContextForCustomer').mockImplementationOnce(async (cust) => {
      expect(resolveBillingLane(cust).mode).toBe('monthly_membership');
      return {
        customer: { id: 'c1', name: 'Jane Doe', tier: 'Gold', city: 'Sarasota' },
        upcomingServices: [{ type: 'Quarterly Pest Control', date: '2026-12-10', window: '10:00 AM - 12:00 PM', tech: 'Adam' }],
        serviceHistory: [],
        billing: { outstandingBalance: 130, hasActivePaymentPlan: true, openInvoices: [{ id: 'inv1', invoice_number: 'WPC-100', status: 'overdue', total: 130, amount_due: 130, due_date: '2026-12-01' }], recentPayments: [] },
        recentCalls: [
          { date: '2026-12-06', summary: 'Spoke with office about schedule', nature: 'job_applicant' },
          { date: '2026-12-05', summary: 'Asked about mosquito add-on.', transcript: 'My dog had a rash after the yard spray.', nature: 'service_question' },
        ],
        visitLoops: { weOwe: [{ description: 'Call back with termite quote' }] },
      };
    });
    const longInbound = `${'Checking on treatment details. '.repeat(20)}What about last month visit?`;
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        return smsCall === 1
          ? makeChain([{ direction: 'inbound', from_phone: '+19415550123', to_phone: '+19412975749' }])
          : makeChain([{ id: 's1', direction: 'inbound', message_body: longInbound, created_at: '2026-12-08T01:00:00Z' }]);
      }
      if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com', city: 'Sarasota', phone: '+19415550123', billing_mode: 'monthly_membership', monthly_rate: 49, waveguard_tier: 'Gold', reservice_token: 'SECRET-TOKEN', active: true }]);
      if (table === 'emails') return makeChain([{ id: 'em1', from_address: 'jane@example.com', to_address: 'contact@wavespestcontrol.com', subject: 'Invoice question', body_text: 'Can I pay Friday?', label_ids: [], received_at: '2026-12-07T15:00:00Z' }]);
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550123', db: mockDb, now: new Date('2026-12-08T01:30:00Z') });
    expect(JSON.stringify(ctx)).not.toContain('SECRET-TOKEN');
    expect(ctx.factsBlock).not.toContain('Spoke with office about schedule');
    expect(ctx.factsBlock).toContain('Asked about mosquito add-on.');
    expect(ctx.crossChannelHoldTexts.join(' ')).toContain('My dog had a rash after the yard spray.');
    expect(ctx.factsBlock).toContain('\nBILLING:\n');
    expect(ctx.ownerContext.join(' ')).not.toContain('$130');
    expect(ctx.ownerContext.join(' ')).toContain('Open promise owed: Call back with termite quote.');
    expect(sentencesFromFactsBlock(ctx.factsBlock)).toEqual([]);
    // Full untruncated (>500 char) inbound text MUST reach labelFactsForInbound and fullInboundTexts
    expect(labelFactsLib.labelFactsForInbound.mock.calls[0][1][0]).toBe(longInbound);
    expect(ctx.fullInboundTexts).toContain(longInbound);
    expect(labelFactsLib.renderLabelFactsSection).not.toHaveBeenCalled();
    spyCtx.mockRestore();
  });

  test('screens ALL prompt inbound SMS (beyond latest 3) in fullInboundTexts and links null-SID historical messages via sms_log', async () => {
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        if (smsCall === 1) return makeChain([]); // not sms_log.id
        if (smsCall === 2) return makeChain([{ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19414910407', message_body: 'Earlier note' }]);
        return makeChain([
          { id: 's4', direction: 'inbound', message_body: 'Routine 3', created_at: '2026-12-08T01:30:00Z' },
          { id: 's3', direction: 'inbound', message_body: 'Routine 2', created_at: '2026-12-08T01:20:00Z' },
          { id: 's2', direction: 'inbound', message_body: 'Routine 1', created_at: '2026-12-08T01:10:00Z' },
          { id: 's1', direction: 'inbound', message_body: 'My dog had a rash after treatment', created_at: '2026-12-08T01:00:00Z' },
        ]);
      }
      if (table === 'messages') {
        return makeChain([{
          id: 'msg-null-sid', direction: 'inbound', twilio_sid: null, created_at: '2026-12-08T01:00:00Z',
          body: 'Earlier note', metadata: {}, customer_id: 'c1', our_endpoint_id: '+19414910407', contact_phone: null, customer_phone: '+19415550199',
        }]);
      }
      return makeChain([]);
    });
    const ctx = await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-null-sid', db: mockDb });
    expect(ctx.blocked).toBe(false);
    expect(ctx.activeLine.number).toBe('+19414910407');
    expect(ctx.fullInboundTexts).toContain('My dog had a rash after treatment');
  });

  test('resolves composer messages.id to linked sms_log row (distinct IDs) and verifies phone + fromNumber', async () => {
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        if (smsCall === 1) return makeChain([]); // not found by sms_log.id === messages.id
        if (smsCall === 2) return makeChain([{ id: 'sl-uuid-9', direction: 'inbound', from_phone: '+19415550142', to_phone: '+19414910407' }]);
        return makeChain([{ id: 'sl-uuid-9', direction: 'inbound', message_body: 'Ants in kitchen', created_at: '2026-12-08T01:30:00Z' }]);
      }
      if (table === 'messages') {
        return makeChain([{
          id: 'msg-uuid-1', direction: 'inbound', twilio_sid: 'SM123456', metadata: {},
          our_endpoint_id: '+19414910407', contact_phone: '+19415550142', customer_phone: null,
        }]);
      }
      return makeChain([]);
    });

    const ctx = await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-uuid-1', fromNumber: '+19414910407', db: mockDb });
    expect(ctx.blocked).toBe(false);
    expect(ctx.activeLine.number).toBe('+19414910407');

    // Mismatched fromNumber on established thread is refused
    smsCall = 0;
    const mismatch = await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-uuid-1', fromNumber: '+19412975749', db: mockDb });
    expect(mismatch).toMatchObject({ blocked: true, code: 'LINE_MISMATCH' });

    // Unlinked message uses metadata.sms_contact_phone and refuses missing endpoint (LINE_UNKNOWN)
    const fallbackDb = jest.fn((table) => {
      if (table === 'messages') {
        return makeChain([{
          id: 'msg-uuid-2', direction: 'inbound', twilio_sid: null,
          metadata: { sms_contact_phone: '+19415550142', sms_our_endpoint_id: '+19414910407' },
          our_endpoint_id: null, contact_phone: '+19415550199', customer_phone: '+19415550199',
        }]);
      }
      return makeChain([]);
    });
    expect((await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-uuid-2', db: fallbackDb })).blocked).toBe(false);

    const noEndpointDb = jest.fn((table) => (table === 'messages'
      ? makeChain([{ id: 'msg-uuid-3', direction: 'inbound', twilio_sid: null, metadata: { sms_contact_phone: '+19415550142' }, our_endpoint_id: null, contact_phone: '+19415550142', customer_phone: null }])
      : makeChain([])));
    expect(await buildRichSmsContext({ phone: '+19415550142', messageId: 'msg-uuid-3', db: noEndpointDb })).toMatchObject({ blocked: true, code: 'LINE_UNKNOWN' });
  });

  test('first-contact draft requires fromNumber, classifies eligible location line, and blocks spoke/unknown lines', async () => {
    const mockDb = jest.fn(() => makeChain([]));
    expect(await buildRichSmsContext({ phone: '+19415550142', db: mockDb })).toMatchObject({ blocked: true, code: 'LINE_UNKNOWN' });
    const ok = await buildRichSmsContext({ phone: '+19415550142', fromNumber: '+19414910407', db: mockDb });
    expect(ok.blocked).toBe(false);
    expect(ok.activeLine.number).toBe('+19414910407');

    const unknown = await buildRichSmsContext({ phone: '+19415550142', fromNumber: '+19415009999', db: mockDb });
    expect(unknown).toMatchObject({ blocked: true, code: 'LINE_NOT_ELIGIBLE' });
    const spoke = await buildRichSmsContext({ phone: '+19415550142', fromNumber: '+19412838194', db: mockDb });
    expect(spoke).toMatchObject({ blocked: true, code: 'SPOKE_LINE_HELD' });
  });

  test('ambiguous shared phone loads line-scoped inbound history for hold checks while withholding account facts', async () => {
    let smsCall = 0;
    const mockDb = jest.fn((table) => {
      if (table === 'sms_log') {
        smsCall += 1;
        return smsCall === 1
          ? makeChain([{ direction: 'inbound', from_phone: '+19415550142', to_phone: '+19412975749' }])
          : makeChain([{ id: 's-hold', direction: 'inbound', message_body: 'My dog had a rash after treatment', created_at: '2026-12-08T01:25:00Z' }]);
      }
      if (table === 'customers') {
        return makeChain([
          { id: 'c1', first_name: 'Alice', last_name: 'One', phone: '+19415550142', active: true },
          { id: 'c2', first_name: 'Bob', last_name: 'Two', phone: '+19415550142', active: true },
        ]);
      }
      return makeChain([]);
    });
    const ctx = await buildRichSmsContext({ phone: '+19415550142', lastMessage: '', db: mockDb });
    expect(ctx.ambiguousSharedPhone).toBe(true);
    expect(ctx.fullInboundTexts).toContain('My dog had a rash after treatment');
    expect(ctx.factsBlock).toContain('Multiple customers share this phone');
  });

  test('checks ALL open leads independently of history cutoff (limit 2) and checks shared re-service eligibility predicate', async () => {
    const leadChains = [];
    let leadCall = 0;
    const leadDb = jest.fn((table) => {
      if (table === 'leads') {
        leadCall += 1;
        // Call 1 = 90-day cutoff list (1 recent lead); Call 2 = cutoff-independent open leads (2 open leads -> ambiguous!)
        const chain = leadCall === 1
          ? makeChain([{ id: 'l-new', status: 'new', converted_at: null, estimate_id: 'e1' }])
          : makeChain([{ id: 'l-new', estimate_id: 'e1' }, { id: 'l-old-180d', estimate_id: null }]);
        leadChains.push(chain);
        return chain;
      }
      return makeChain([]);
    });
    const leadCtx = await buildRichSmsContext({ phone: '+19415550142', fromNumber: '+19412975749', db: leadDb });
    expect(leadCtx.primaryLeadId).toBeNull();
    expect(leadChains).toHaveLength(2);
    // Second leads query MUST NOT apply created_at cutoff and MUST stop at limit(2)
    expect(leadChains[1].where.mock.calls.some((c) => c[0] === 'created_at')).toBe(false);
    expect(leadChains[1].limit).toHaveBeenCalledWith(2);

    // Re-service eligibility uses reservice-scheduler shared predicate
    const resched = require('../services/reservice-scheduler');
    const spyEnabled = jest.spyOn(resched, 'reserviceSelfServeEnabled').mockReturnValue(true);
    const spyLanes = jest.spyOn(resched, 'loadEligibleReserviceLanesStrict').mockResolvedValue(['pest']);
    const spyCtx = jest.spyOn(ContextAggregator, 'getContextForCustomer').mockResolvedValue({
      customer: { id: 'c1', name: 'Jane Doe', tier: 'Gold', city: 'Sarasota' },
      upcomingServices: [],
      serviceHistory: [{ type: 'One-Time Pest', date: '2026-11-01' }],
      billing: { outstandingBalance: 0, openInvoices: [], recentPayments: [] },
      recentCalls: [],
      visitLoops: { weOwe: [] },
    });
    const custDb = jest.fn((table) => {
      if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', phone: '+19415550123', active: true }]);
      return makeChain([]);
    });
    const eligibleCtx = await buildRichSmsContext({ phone: '+19415550123', fromNumber: '+19412975749', db: custDb });
    expect(eligibleCtx.phoneMatchesCustomerPhone).toBe(true);
    expect(eligibleCtx.canOfferReservice).toBe(true);
    expect(spyLanes).toHaveBeenCalledWith('c1', custDb);

    // One-time / ineligible recurring plan -> loadEligibleReserviceLanesStrict returns [] -> canOfferReservice=false
    spyLanes.mockResolvedValueOnce([]);
    const ineligibleCtx = await buildRichSmsContext({ phone: '+19415550123', fromNumber: '+19412975749', db: custDb });
    expect(ineligibleCtx.canOfferReservice).toBe(false);

    spyEnabled.mockRestore();
    spyLanes.mockRestore();
    spyCtx.mockRestore();
  });

  test('derives reschedule eligibility from soonestUpcomingVisit (excludes on_site, includes rescheduled) and checks estimateDeliverableUnderGate (grouped fallback + legacy autofill hold)', async () => {
    const spyCtx = jest.spyOn(ContextAggregator, 'getContextForCustomer').mockResolvedValue({
      customer: { id: 'c1', name: 'Jane Doe', tier: 'Gold', city: 'Sarasota' },
      upcomingServices: [{ type: 'Quarterly Pest', date: '2026-12-08', status: 'on_site' }],
      serviceHistory: [],
      billing: { outstandingBalance: 0, openInvoices: [], recentPayments: [] },
      recentCalls: [],
      visitLoops: { weOwe: [] },
    });
    const featureGates = require('../config/feature-gates');
    const spyGate = jest.spyOn(featureGates, 'isEnabled').mockImplementation((k) => k === 'sendRequiresServerPricing');
    try {
      // Case 1: scheduled_services returns NO pending/confirmed/rescheduled rows (only on_site exists in ContextAggregator)
      // AND sent SERVER estimate has a grouped sibling with CLIENT_FALLBACK -> linkable=false, hasUpcomingVisit=false.
      let estCall = 0;
      const dbCase1 = jest.fn((table) => {
        if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', phone: '+19415550123', active: true }]);
        if (table === 'scheduled_services') return makeChain([]);
        if (table === 'estimates') {
          estCall += 1;
          return estCall === 1
            ? makeChain([{
              id: 'e-parent', token: 'tok-1', customer_id: 'c1', estimate_slug: 'EST-2026-9100',
              status: 'sent', pricing_authority: 'SERVER', estimate_group_id: 'grp-1',
              expires_at: '2026-12-30T00:00:00Z', service_interest: 'Pest',
            }])
            : makeChain([{
              id: 'e-sibling', status: 'sent', pricing_authority: 'CLIENT_FALLBACK', price_locked_at: null, estimate_data: {},
            }]);
        }
        return makeChain([]);
      });
      const ctx1 = await buildRichSmsContext({ phone: '+19415550123', fromNumber: '+19412975749', db: dbCase1, now: new Date('2026-12-08T15:00:00Z') });
      expect(ctx1.hasUpcomingVisit).toBe(false);
      expect(ctx1.estimates[0].linkable).toBe(false);

      // Case 2: gate OFF, legacy autofill-held estimate -> STILL linkable=false;
      // AND a 'rescheduled' placeholder visit returned by soonestUpcomingVisit -> hasUpcomingVisit=true even when ContextAggregator.upcomingServices is empty.
      spyGate.mockReturnValue(false);
      spyCtx.mockResolvedValueOnce({
        customer: { id: 'c1', name: 'Jane Doe', tier: 'Gold', city: 'Sarasota' },
        upcomingServices: [],
        serviceHistory: [],
        billing: { outstandingBalance: 0, openInvoices: [], recentPayments: [] },
        recentCalls: [],
        visitLoops: { weOwe: [] },
      });
      const dbCase2 = jest.fn((table) => {
        if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', phone: '+19415550123', active: true }]);
        if (table === 'scheduled_services') {
          return makeChain([{
            id: 'ss-rebook', customer_id: 'c1', scheduled_date: '2026-12-10',
            window_start: '09:00:00', window_end: '11:00:00', service_type: 'Quarterly Pest',
            status: 'rescheduled', source_action: null, customer_confirmed: true,
          }]);
        }
        if (table === 'estimates') {
          return makeChain([{
            id: 'e-legacy', token: 'tok-2', customer_id: 'c1', estimate_slug: 'EST-2026-9101',
            status: 'sent', pricing_authority: 'SERVER', expires_at: '2026-12-30T00:00:00Z', service_interest: 'Pest',
            estimate_data: {
              inputs: { propertyType: 'residential' },
              result: { recurring: { services: [{ service: 'pest', footprintWasDefaulted: true, priceOverridden: false }] } },
            },
          }]);
        }
        return makeChain([]);
      });
      const ctx2 = await buildRichSmsContext({ phone: '+19415550123', fromNumber: '+19412975749', db: dbCase2, now: new Date('2026-12-08T15:00:00Z') });
      expect(ctx2.hasUpcomingVisit).toBe(true);
      expect(ctx2.estimates[0].linkable).toBe(false);

      // Case 3: clean SERVER estimate with no legacy hold -> linkable=true (proves positive path works)
      const dbCase3 = jest.fn((table) => {
        if (table === 'customers') return makeChain([{ id: 'c1', first_name: 'Jane', phone: '+19415550123', active: true }]);
        if (table === 'estimates') {
          return makeChain([{
            id: 'e-clean', token: 'tok-3', customer_id: 'c1', estimate_slug: 'EST-2026-9102',
            status: 'sent', pricing_authority: 'SERVER', expires_at: '2026-12-30T00:00:00Z', service_interest: 'Pest',
          }]);
        }
        return makeChain([]);
      });
      const ctx3 = await buildRichSmsContext({ phone: '+19415550123', fromNumber: '+19412975749', db: dbCase3, now: new Date('2026-12-08T15:00:00Z') });
      expect(ctx3.estimates[0].linkable).toBe(true);
    } finally {
      spyGate.mockRestore();
      spyCtx.mockRestore();
    }
  });
});
