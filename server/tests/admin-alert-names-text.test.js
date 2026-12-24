// Owner audit 2026-10-01: admin alerts say WHO and WHAT, so they are actionable without
// opening anything. Four prod alerts that named neither: the SMS / email follow-up bells,
// "Payment failed", "Prepaid coverage needs review", and "Estimate accepted". All names are
// synthetic. docs/admin-notifications.md is the contract (composeAdminAlert throws under
// NODE_ENV=test on any breach, so a green run proves the rule too).
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'n1' })),
  // The real close helpers: the supersede selection is what the tests read.
  _private: jest.requireActual('../services/notification-service')._private,
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const NotificationService = require('../services/notification-service');
const { MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('../services/admin-alert-compose');
const { ringOverdueBell } = require('../services/sms-operational-actions');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const { buildAcceptNotificationPayload } = require('../routes/estimate-public');
const { _prepayCoverageCopy: prepayCoverageCopy } = require('../services/schedule-integrity-watchdog');

// The customer lookup is faked. A notifications query is a real knex builder (no
// connection): awaiting it records the UPDATE it would have sent.
const kx = require('knex')({ client: 'pg' });
const sentUpdates = [];
const trxFor = (customer) => {
  const trx = (table) => {
    if (table !== 'notifications') return { where: () => ({ first: async () => customer }) };
    const builder = kx(table);
    builder.then = (resolve, reject) => { sentUpdates.push(builder.toSQL().toNative()); return Promise.resolve(1).then(resolve, reject); };
    return builder;
  };
  trx.raw = (...args) => kx.raw(...args);
  return trx;
};
const CUSTOMER_ID = '00000000-0000-4000-8000-0000000000c1';
const sourceAt = new Date('2026-09-29T14:46:00Z'); // 10:46 AM ET

const row = (extra = {}) => ({
  id: 'commit-1', kind: 'send_estimate', description: 'send the estimate',
  evidence: [{ quote: 'Swarming termites mobile home tenting free estimate', matched: true }],
  sms_context: { basis: 'ask' }, ...extra,
});
const ring = (over = {}, customer = { first_name: 'Albert', last_name: 'Clark' }) => ringOverdueBell(trxFor(customer), {
  row: row(over.row), message: { id: 'sms-1', customer_id: CUSTOMER_ID, created_at: sourceAt, message_body: 'Hi, swarming termites in my mobile home, can I get a free estimate?' },
  verdict: { verdict: 'open', ...over.verdict }, dedupeKey: 'sms-commitment-customer:cust-1', ...over.args,
});
const lastCall = () => NotificationService.notifyAdmin.mock.calls.at(-1);

beforeEach(() => {
  NotificationService.notifyAdmin.mockClear();
  sentUpdates.length = 0;
});

describe('follow-up bell (SMS and email share ringOverdueBell)', () => {
  test('an unanswered estimate request names the customer and quotes their words', async () => {
    await ring();
    const [category, title, body, opts] = lastCall();
    expect(category).toBe('alert');
    expect(title).toBe('Comms — send Albert Clark the estimate');
    expect(body).toBe('“Swarming termites mobile home tenting free estimate” (Sep 29) — no estimate sent yet.');
    expect(body.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
    expect(opts.detail).toContain('Albert Clark');
    expect(opts.detail).toContain('“Swarming termites mobile home tenting free estimate”');
    expect(opts.detail).toContain('do not establish completion');
  });

  test('the row says whether the words carry card or account details, read before they are cleaned, for any promise in the group', async () => {
    await ring();
    expect(lastCall()[3].metadata.billing).toBe(false);
    const money = row({ id: 'commit-2', evidence: [{ quote: 'use 123456789012 for it each month', matched: true }] });
    await ring({ args: { promises: [row(), money] } });
    expect(lastCall()[3].metadata.billing).toBe(true);
  });

  test('a quote that leaves out the card number does not hide that its text has one, alone or in a group', async () => {
    const plain = { evidence: [{ quote: 'Please call me tomorrow', matched: true }] };
    const said = (message_body) => ({ id: 'sms-1', customer_id: CUSTOMER_ID, created_at: '2026-09-27T14:43:20Z', message_body });
    await ring({ row: plain, args: { message: said('Please call me tomorrow about the gate') } });
    expect(lastCall()[3].metadata.billing).toBe(false);
    await ring({ row: plain, args: { message: said('Please call me tomorrow, use 4242 4242 4242 4242') } });
    expect(lastCall()[3].metadata.billing).toBe(true);
    const other = (source_body) => row({ ...plain, id: 'commit-2', sms_log_id: 'sms-2', source_body });
    await ring({ row: plain, args: { message: said('Hi'), promises: [row(plain), other('Please call me tomorrow about the gate')] } });
    expect(lastCall()[3].metadata.billing).toBe(false);
    await ring({ row: plain, args: { message: said('Hi'), promises: [row(plain), other('Please call me tomorrow, use 4242 4242 4242 4242')] } });
    expect(lastCall()[3].metadata.billing).toBe(true);
  });

  test('dedupe, bell, link and metadata are unchanged; the rule stamps are added', async () => {
    await ring();
    const [, , , opts] = lastCall();
    expect(opts).toMatchObject({ bell: true, dedupeKey: 'sms-commitment-customer:cust-1', dedupeOpenOnly: true, refreshOnDedupe: true,
      link: `/admin/customers?customerId=${CUSTOMER_ID}&tab=comms` });
    expect(opts.metadata).toMatchObject({ triggerKey: 'sms_operational_followup', customerId: CUSTOMER_ID, sms_log_id: 'sms-1',
      commitment_id: 'commit-1', kind: 'send_estimate', verification: 'open',
      area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'promise_fulfilled', subject: { type: 'customer', id: CUSTOMER_ID } });
  });

  test('one open row per promise: a fresh row closes the older rows with the same key', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'n-new', deduped: false });
    await ring();
    expect(sentUpdates).toHaveLength(1);
    const { sql, bindings } = sentUpdates[0];
    expect(sql).toMatch(/^update "notifications" set "done_at" = COALESCE\(done_at, \$1::timestamptz\), "done_by" = \$2/);
    expect(bindings).toEqual(expect.arrayContaining(['supersede', 'Replaced by a newer reminder for the same promise', 'admin', 'sms-commitment-customer:cust-1', 'n-new']));
    // The newest row is excluded; the older ones are selected by the system closer's rule.
    expect(sql).toContain('and not "id" = $8');
    // Open rows, OR rows a PERSON (or the quiet fall-off) marked done (taken over, so their Reopen cannot
    // bring an obsolete duplicate back). A row a system component closed matches
    // neither arm, so it is left alone.
    expect(sql).toMatch(/\("done_at" is null or COALESCE\(\(\(done_by ~ '\^\[0-9\]\+\$' OR .*done_by = 'claude'\) OR done_by = 'quiet-72h'\), false\)\)/);
  });

  test('a deduped ring also closes rows an older build left open; the email bell shares the fix', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'n-standing', deduped: true });
    await ring({ args: { sourceIdField: 'email_id', triggerKey: 'email_operational_followup' } });
    expect(sentUpdates).toHaveLength(1);
    expect(sentUpdates[0].bindings).toContain('n-standing');
  });

  test('one text with two promises: one alert, naming the customer and both promises (owner 2026-10-22)', async () => {
    const quote = "Adam will be out there and he'll look into how we can resolve it";
    const promise = (id, description) => row({ id, kind: 'other', description, evidence: [{ quote, matched: true }], sms_context: { basis: 'promise' } });
    const first = promise('commit-1', 'will be out there');
    await ring({ row: first, args: { dedupeKey: 'sms-commitment-customer:cust-1', promises: [first, promise('commit-2', "he'll look into how we can resolve it")] } });
    const [, title, body, opts] = lastCall();
    expect(title).toBe('Comms — follow up with Albert Clark');
    expect(body).toMatch(/^We said “will be out there” and “he'll look into/);
    expect(body.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
    expect(opts.dedupeKey).toBe('sms-commitment-customer:cust-1');
    expect(opts.detail).toContain('Albert Clark');
    expect(opts.detail).toContain('• “will be out there”');
    expect(opts.detail).toContain("• “he'll look into how we can resolve it”");
    expect(opts.metadata.commitment_ids).toEqual(['commit-1', 'commit-2']);
  });

  // Owner 2026-11-16, "one alert for each customer": a customer's text follow-ups share one alert.
  const GATE_AT = new Date('2026-10-02T15:00:00Z'); // Oct 2, 11:00 AM ET
  const gateAsk = (extra = {}) => row({ id: 'commit-2', kind: 'callback', description: 'call me back about the gate', sms_log_id: 'sms-2',
    source_created_at: GATE_AT, evidence: [{ quote: 'Please call me back about the gate', matched: true }], ...extra });
  const customerAlert = (lead, promises) => ring({ row: lead, args: { dedupeKey: `sms-commitment-customer:${CUSTOMER_ID}`, promises,
    spokeFor: ['sms-1', 'sms-2'], message: { id: lead.sms_log_id, customer_id: CUSTOMER_ID, created_at: lead.source_created_at, message_body: '' } } });

  test('follow-ups from two texts: the lead is quoted with its day, the rest are counted, each line names its own day', async () => {
    const lead = gateAsk();
    await customerAlert(lead, [lead, row({ sms_log_id: 'sms-1', source_created_at: sourceAt })]);
    const [, title, body, opts] = lastCall();
    expect(title).toBe('Comms — follow up with Albert Clark');
    expect(body).toBe('“call me back about the gate” (Oct 2) and 1 more — nothing on record shows them done.');
    expect(opts.detail.split('\n')).toEqual([
      'Albert Clark: asked in 2 texts.',
      '• “call me back about the gate” (Oct 2)',
      '• “Swarming termites mobile home tenting free estimate” (Sep 29)',
      '2 follow-ups from 2 texts are still open. The available follow-up records do not establish completion. Open the customer profile to take the next step.',
    ]);
    // The list keeps the alert's order; itemKeys is the same set sorted, so only a change of members rewrites the row.
    expect(opts.metadata).toMatchObject({ commitment_id: 'commit-2', sms_log_id: 'sms-2', commitment_ids: ['commit-2', 'commit-1'],
      itemKeys: ['commit-1', 'commit-2'], spoke_for: ['sms-1', 'sms-2'] });
  });

  test('two texts that hold a customer ask and our own promise say both; our promise in the lead reads "We said"', async () => {
    const ours = gateAsk({ kind: 'other', description: 'will be out there', evidence: [{ quote: 'Adam will be out there Friday', matched: true }],
      sms_context: { basis: 'promise' } });
    await customerAlert(ours, [ours, row({ sms_log_id: 'sms-1', source_created_at: sourceAt })]);
    const [, , body, opts] = lastCall();
    expect(body).toBe('We said “will be out there” (Oct 2) and 1 more — nothing on record shows them done.');
    expect(opts.detail.split('\n')[0]).toBe('Albert Clark: asked or promised in 2 texts.');
  });

  test('two texts of our own promises say we promised them, and two follow-ups of one kind keep that kind\'s headline', async () => {
    const promise = (extra) => gateAsk({ kind: 'other', sms_context: { basis: 'promise' }, ...extra });
    const lead = promise({ description: 'will be out there', evidence: [{ quote: 'Adam will be out there Friday', matched: true }] });
    await customerAlert(lead, [lead, promise({ id: 'commit-1', sms_log_id: 'sms-1', source_created_at: sourceAt, description: 'send the invoice',
      evidence: [{ quote: 'We will send the invoice today', matched: true }] })]);
    expect(lastCall()[3].detail.split('\n')[0]).toBe('Albert Clark: we promised these in 2 texts.');
    const report = (extra) => row({ kind: 'send_estimate', ...extra });
    const first = report({ id: 'commit-2', sms_log_id: 'sms-2', source_created_at: GATE_AT });
    await customerAlert(first, [first, report({ sms_log_id: 'sms-1', source_created_at: sourceAt })]);
    expect(lastCall()[1]).toBe('Comms — send Albert Clark the estimate');
  });

  test('a suppressed ring has no row to keep, so nothing is closed', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: null, suppressed: true });
    await ring();
    expect(sentUpdates).toHaveLength(0);
  });

  test('a staff promise is worded as ours, and a late finish says so', async () => {
    await ring({ row: { kind: 'other', evidence: [{ quote: "Gonna knock out your quarterly spray tomorrow" }], sms_context: { basis: 'promise' } },
      verdict: { late: true, verdict: 'fulfilled' } });
    const [, title, body, opts] = lastCall();
    expect(title).toBe('Comms — follow up with Albert Clark');
    expect(body).toBe('We said “Gonna knock out your quarterly spray tomorrow” (Sep 29) — done only after the promised time.');
    expect(opts.detail).toContain('only after the promised deadline');
    expect(opts.metadata.verification).toBe('kept_late');
  });

  test('two promises from one text each quote their own words, not the same first sentence', async () => {
    const quote = 'Sure, we can switch the spray day to Friday. Also I will mail the receipt to the new billing address';
    const bodies = [];
    for (const description of ['switch the spray day to Friday', 'mail the receipt']) {
      await ring({ row: { kind: 'other', description, evidence: [{ quote }], sms_context: { basis: 'promise' } } });
      const [, , body, opts] = lastCall();
      bodies.push(body);
      expect(opts.detail).toContain(quote);
    }
    expect(bodies[0]).toBe('We said “switch the spray day to Friday” (Sep 29) — nothing on record shows it done.');
    expect(bodies[1]).toBe('We said “mail the receipt” (Sep 29) — nothing on record shows it done.');
  });

  test('short descriptions are quoted too, as the sender wrote them', async () => {
    const quote = "OK, I'll Call and Refund today";
    await ring({ row: { kind: 'other', description: 'call', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Call” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: 'refund', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Refund” (Sep 29) — nothing on record shows it done.');
  });

  test('a description found only inside another word keeps the first sentence', async () => {
    await ring({ row: { kind: 'other', description: 'change address', evidence: [{ quote: 'We can exchange address labels tomorrow. Thanks!' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “We can exchange address labels tomorrow” (Sep 29) — nothing on record shows it done.');
  });

  test('descriptions in any script are matched, with word edges where the script has them', async () => {
    const arabic = 'نعم سنغير موعد الرش. سأرسل الفاتورة غدا';
    await ring({ row: { kind: 'other', description: 'سأرسل الفاتورة', evidence: [{ quote: arabic }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “سأرسل الفاتورة” (Sep 29) — nothing on record shows it done.');
    const chinese = '好的，我们明天改喷洒时间。我也会寄发票给您';
    await ring({ row: { kind: 'other', description: '寄发票', evidence: [{ quote: chinese }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “寄发票” (Sep 29) — nothing on record shows it done.');
    // a kana description ending in the prolonged-sound mark matches inside unspaced text
    await ring({ row: { kind: 'other', description: 'フォロー', evidence: [{ quote: '明日フォローします' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “フォロー” (Sep 29) — nothing on record shows it done.');
    // a description ending in a combining vowel mark still needs a whole word
    await ring({ row: { kind: 'other', description: 'سأرسلُ', evidence: [{ quote: 'سأرسلُها غدا' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “سأرسلُها غدا” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: 'سأرسلُ', evidence: [{ quote: 'نعم. سأرسلُ غدا' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “سأرسلُ” (Sep 29) — nothing on record shows it done.');
    // an Arabic description found only inside a longer word keeps the first sentence
    await ring({ row: { kind: 'other', description: 'سأرسل', evidence: [{ quote: 'وسأرسلها غدا' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “وسأرسلها غدا” (Sep 29) — nothing on record shows it done.');
  });

  test('a matched slice with sentence punctuation inside keeps the first-sentence headline', async () => {
    await ring({ row: { kind: 'other', description: 'mail the receipt. Then I will call you', evidence: [{ quote: 'I will mail the receipt. Then I will call you Friday' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “I will mail the receipt” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: 'call! then issue the refund', evidence: [{ quote: 'Okay. I will call! then issue the refund' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
  });

  test('a slice the alert rules reject (a redacted address tag) keeps the first-sentence headline', async () => {
    await ring({ row: { kind: 'other', description: 'service 123 Main St tomorrow', evidence: [{ quote: 'Okay. I will service 123 Main St tomorrow' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
  });

  test('promises that differ only in a contact detail each find their own slice before redaction', async () => {
    const quote = 'I will email alice@example.test and then email amy@example.test';
    const bodies = [];
    for (const description of ['email alice@example.test', 'email amy@example.test']) {
      await ring({ row: { kind: 'other', description, evidence: [{ quote }], sms_context: { basis: 'promise' } } });
      bodies.push(lastCall()[2]);
    }
    for (const b of bodies) expect(b).not.toContain('alice@example.test');
    for (const b of bodies) expect(b).not.toContain('amy@example.test');
  });

  test('Korean noun stems with attached endings are matched without a word edge', async () => {
    const quote = '네 전화드리고 환불하겠습니다';
    await ring({ row: { kind: 'other', description: '전화', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “전화” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: '환불', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “환불” (Sep 29) — nothing on record shows it done.');
  });

  test('a Latin word with a Japanese or Korean ending attached is still matched (PDFを)', async () => {
    const quote = '明日PDFを送ります。URLも送ります';
    await ring({ row: { kind: 'other', description: 'PDF', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “PDF” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: 'URL', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “URL” (Sep 29) — nothing on record shows it done.');
    await ring({ row: { kind: 'other', description: '파일', evidence: [{ quote: 'PDF파일을 보내겠습니다' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “파일” (Sep 29) — nothing on record shows it done.');
    // a Latin neighbour is still a word: change address inside exchange address does not match
    await ring({ row: { kind: 'other', description: 'PDF', evidence: [{ quote: 'Send the PDFs today' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Send the PDFs today” (Sep 29) — nothing on record shows it done.');
  });

  test('a period inside a word (email, decimal) keeps the slice; a sentence break still falls back', async () => {
    await ring({ row: { kind: 'other', description: 'send 2.5 gallons', evidence: [{ quote: 'Sure. We will send 2.5 gallons Friday' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “send 2.5 gallons” (Sep 29) — nothing on record shows it done.');
    const quote = 'I will email alice@example.test and email amy@example.test';
    await ring({ row: { kind: 'other', description: 'email alice@example.test', evidence: [{ quote }], sms_context: { basis: 'promise' } } });
    const first = lastCall()[2];
    expect(first).toMatch(/^We said “email /);
    expect(first).not.toContain('alice@example.test');
    await ring({ row: { kind: 'other', description: 'mail the receipt. then call', evidence: [{ quote: 'Okay. I will mail the receipt. then call' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
    // no space after the stop, next sentence capitalized: still a break
    await ring({ row: { kind: 'other', description: 'mail the receipt.Then call', evidence: [{ quote: 'Okay. I will mail the receipt.Then call' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
    // a period before a closing quote is a break too
    await ring({ row: { kind: 'other', description: 'Tell her “I mailed it.” Then call her', evidence: [{ quote: 'Okay. Tell her “I mailed it.” Then call her' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
    // an email followed by a sentence with no space: judged before redaction, still a break
    await ring({ row: { kind: 'other', description: 'email alice@example.com.Then call', evidence: [{ quote: 'Okay. I will email alice@example.com.Then call' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Okay” (Sep 29) — nothing on record shows it done.');
    // a bare domain is a URL too
    await ring({ row: { kind: 'other', description: 'visit example.com', evidence: [{ quote: 'Sure. I will visit example.com later' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Sure” (Sep 29) — nothing on record shows it done.');
    // a URL is a path the alert rules forbid: the headline keeps the first sentence
    await ring({ row: { kind: 'other', description: 'visit https://example.com/help', evidence: [{ quote: 'Sure. I will visit https://example.com/help later' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Sure” (Sep 29) — nothing on record shows it done.');
  });

  test('a description that is not in the quote keeps the first sentence', async () => {
    await ring({ row: { kind: 'other', description: 'reschedule the visit', evidence: [{ quote: 'Gonna knock out your quarterly spray tomorrow. Thanks!' }], sms_context: { basis: 'promise' } } });
    expect(lastCall()[2]).toBe('We said “Gonna knock out your quarterly spray tomorrow” (Sep 29) — nothing on record shows it done.');
  });

  test('an uncertain verdict says the agent cannot tell', async () => {
    await ring({ row: { kind: 'callback', evidence: [{ quote: 'please call me back about the gate' }] }, verdict: { verdict: 'uncertain' } });
    const [, title, body] = lastCall();
    expect(title).toBe('Comms — call Albert Clark back');
    expect(body).toBe("“please call me back about the gate” (Sep 29) — can't tell if it was done.");
  });

  test('a call-back promise carries Call and Called back; any other row clears them', async () => {
    const CALLED_BACK = {
      kind: 'call_back',
      items: [
        { id: 'call', label: 'Call', prompt: 'Waves rings your phone first, then you press 1 to connect.', args: { customerId: CUSTOMER_ID } },
        { id: 'called_back', label: 'Called back' },
      ],
    };
    await ring({ row: { kind: 'callback', evidence: [{ quote: 'please call me back about the gate' }] } });
    expect(lastCall()[3].metadata.buttons).toEqual(CALLED_BACK);
    await ring({ row: { kind: 'send_estimate', evidence: [{ quote: 'send me the price for the lawn' }] } });
    expect(lastCall()[3].metadata.buttons).toBeNull();
    // One text with a call-back and another promise: the shared row is not call-back only.
    const callback = row({ id: 'commit-1', kind: 'callback', evidence: [{ quote: 'call me back', matched: true }], sms_context: { basis: 'promise' } });
    const estimate = row({ id: 'commit-2', kind: 'send_estimate', evidence: [{ quote: 'send the price', matched: true }], sms_context: { basis: 'promise' } });
    await ring({ row: callback, args: { dedupeKey: 'sms-commitment-customer:cust-1', promises: [callback, estimate] } });
    expect(lastCall()[3].metadata.buttons).toBeNull();
    await ring({ row: callback, args: { dedupeKey: 'sms-commitment-customer:cust-1', promises: [callback, row({ ...callback, id: 'commit-3' })] } });
    expect(lastCall()[3].metadata.buttons).toEqual(CALLED_BACK);
    // An email call-back promise gets none: Done's settle step settles text follow-ups only.
    await ring({ row: { kind: 'callback', evidence: [{ quote: 'please call me back about the gate' }] }, args: { sourceIdField: 'email_id', triggerKey: 'email_operational_followup' } });
    expect(lastCall()[3].metadata.buttons).toBeNull();
    // notifyAdmin's refresh merge lets that null win over a standing row's old button.
    const { mergeRefreshMetadata } = jest.requireActual('../services/notification-service')._private;
    expect(mergeRefreshMetadata({ buttons: CALLED_BACK, kind: 'callback' }, { buttons: null }, false).buttons).toBeNull();
  });

  test('the text and missed-call bells fall back to Handled and Called back when no callable record is named', () => {
    expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: null, message: 'Is Friday still on?' }).alert)
      .toEqual({ buttons: { kind: 'close_note', items: [{ id: 'handled', label: 'Handled' }] } });
    expect(TRIGGER_REGISTRY.customer_missed_call.build({ name: 'Albert Clark', phone: '+19415550188' }).alert)
      .toEqual({ buttons: { kind: 'close_note', items: [{ id: 'called_back', label: 'Called back' }] } });
  });

  test('a row about one caller puts Call first, naming the call, smsSid, or customer to read again at the tap', () => {
    const CALL_ID = '00000000-0000-4000-8000-0000000000d1';
    const SMS_SID = 'SM11111111111111111111111111111111';
    const call = (args) => ({ id: 'call', label: 'Call', prompt: 'Waves rings your phone first, then you press 1 to connect.', args });
    const HANDLED = { id: 'handled', label: 'Handled' };
    const CALLED_BACK = { id: 'called_back', label: 'Called back' };
    const callRow = { name: 'Albert Clark', phone: '+19415550188', callLogId: CALL_ID, count: 3, unanswered: 2 };
    expect(TRIGGER_REGISTRY.customer_missed_call.build(callRow).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ callLogId: CALL_ID }), CALLED_BACK] } });
    expect(TRIGGER_REGISTRY.customer_voicemail_callback.build(callRow).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ callLogId: CALL_ID }), CALLED_BACK] } });
    expect(TRIGGER_REGISTRY.customer_voicemail_callback.build({ ...callRow, callLogId: undefined }).alert)
      .toEqual({ buttons: { kind: 'close_note', items: [CALLED_BACK] } });
    for (const key of ['promise_chaser', 'relay_unbooked_call']) {
      expect(TRIGGER_REGISTRY[key].build(callRow).alert).toEqual({ buttons: { kind: 'call_back', items: [call({ callLogId: CALL_ID })] } });
      // No call named: the row is written as before, with no button.
      expect(TRIGGER_REGISTRY[key].build({ ...callRow, callLogId: undefined }).alert).toBeUndefined();
    }
    expect(TRIGGER_REGISTRY.customer_landline_from_call.build({ customerId: CUSTOMER_ID, name: 'Albert Clark' }).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ customerId: CUSTOMER_ID })] } });
    // Customer texts carry Call + Handled (owner 2026-12-04 "fast path"): smsSid preferred, else customerId; no callable id keeps Handled only.
    expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: CUSTOMER_ID, twilioSid: SMS_SID, message: 'Is Friday still on?' }).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ smsSid: SMS_SID }), HANDLED] } });
    expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: CUSTOMER_ID, message: 'Call', leadPreference: 'call' }).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ customerId: CUSTOMER_ID }), HANDLED] } });
    expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: CUSTOMER_ID, message: 'Text', leadPreference: 'text' }).alert)
      .toEqual({ buttons: { kind: 'call_back', items: [call({ customerId: CUSTOMER_ID }), HANDLED] } });
    expect(TRIGGER_REGISTRY.sms_reply.build({ threadId: null, message: 'Call', leadPreference: 'call' }).alert)
      .toEqual({ buttons: { kind: 'close_note', items: [HANDLED] } });
  });

  test('scheduling kinds land in Schedule', async () => {
    await ring({ row: { kind: 'schedule_visit', evidence: [{ quote: 'can you come Friday morning' }] } });
    expect(lastCall()[1]).toBe("Schedule — schedule Albert Clark's visit");
  });

  test('contact details in the quote are masked, in the why and in the detail', async () => {
    await ring({ row: { evidence: [{ quote: 'text the estimate to 941-555-0142 or dana@example.test please' }] } });
    const [, , body, opts] = lastCall();
    for (const text of [body, opts.detail]) {
      expect(text).not.toContain('941-555-0142');
      expect(text).not.toContain('dana@example.test');
    }
    expect(body).toContain('***0142');
  });

  test('a long quote is cut inside the 110 character why and kept whole in detail', async () => {
    const quote = 'we have wasps and ants and a leaking irrigation line near the back lanai and would love a full quote soon please';
    await ring({ row: { evidence: [{ quote }] } });
    const [, , body, opts] = lastCall();
    expect(body.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
    expect(body).toContain('…”');
    expect(body.endsWith('— no estimate sent yet.')).toBe(true);
    expect(opts.detail).toContain(`“${quote}”`);
  });

  test('a long name is cut to keep the headline inside 60 characters', async () => {
    await ring({}, { first_name: 'Bartholomew-Alexander', last_name: 'Montgomery-Featherstonehaugh' });
    const title = lastCall()[1];
    expect(title.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
    // Shortened at a word with a visible ellipsis, never shaved mid-word.
    expect(title).toBe('Comms — send Bartholomew-Alexander… the estimate');
  });

  test('every Waves commitment kind has its own wording, none falls through to the generic one', async () => {
    const { COMMITMENT_KINDS, kindBelongsToParty } = require('../services/call-commitments');
    for (const kind of COMMITMENT_KINDS.filter((k) => k !== 'other' && kindBelongsToParty('waves', k))) {
      await ring({ row: { kind } });
      expect(lastCall()[1]).not.toBe('Comms — follow up with Albert Clark');
    }
    await ring({ row: { kind: 'send_reschedule_link', evidence: [{ quote: 'send me a link to move my appointment' }] } });
    expect(lastCall()[1]).toBe('Schedule — send Albert Clark the reschedule link');
    expect(lastCall()[2]).toBe('“send me a link to move my appointment” (Sep 29) — no reschedule link sent yet.');
  });

  test('no customer on file still rings, with a generic name', async () => {
    await ring({}, null);
    expect(lastCall()[1]).toBe('Comms — send the customer the estimate');
  });

  test('an email source is worded for email with the sender name and quote', async () => {
    await ring({ row: { sms_context: { basis: 'ask' }, evidence: [{ quote: 'Could you email me the termite report', email_id: 'e1' }], kind: 'send_report' },
      args: { sourceIdField: 'email_id', triggerKey: 'email_operational_followup', dedupeKey: 'email-commitment:commit-1' } });
    const [, title, body, opts] = lastCall();
    expect(title).toBe('Comms — send Albert Clark the report');
    expect(body).toBe('“Could you email me the termite report” (Sep 29) — no report sent yet.');
    expect(opts.detail).toContain('asked by email');
    expect(opts.metadata).toMatchObject({ triggerKey: 'email_operational_followup', email_id: 'sms-1' });
    expect(opts.dedupeKey).toBe('email-commitment:commit-1');
  });

  test('falls back to the description, then the message, when no quote is stored', async () => {
    await ring({ row: { evidence: null, description: 'send the estimate for the lanai' } });
    expect(lastCall()[2]).toContain('“send the estimate for the lanai”');
    await ring({ row: { evidence: [], description: null } });
    expect(lastCall()[2]).toContain('“Hi, swarming termites in my mobile home, can I get a free estimate”');
  });
});

describe('a promise rings once (owner 2026-10-14)', () => {
  // The open-row probe itself lives in notifyAdmin (dedupeOpenOnly; see
  // notification-admin-dedupe-window.test.js). Here: what ringOverdueBell asks for.
  test('only an open row is the standing one, at any age, and a refresh never rings', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'n-open', deduped: true });
    await ring();
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const opts = lastCall()[3];
    expect(opts).toMatchObject({ dedupeOpenOnly: true, refreshOnDedupe: true, bell: true, dedupeKey: 'sms-commitment-customer:cust-1' });
    expect(opts.dedupeWindowMs).toBeUndefined();
    expect(opts.ringOnRefresh()).toBe(false);
    // Strays of the same key still close, as before.
    expect(sentUpdates).toHaveLength(1);
    expect(sentUpdates[0].bindings).toContain('n-open');
  });

  test('a fresh row (first time, or a person closed the old one) carries the same bell and metadata', async () => {
    NotificationService.notifyAdmin.mockResolvedValueOnce({ id: 'n-fresh', deduped: false });
    await ring();
    const opts = lastCall()[3];
    expect(opts).toMatchObject({ bell: true, dedupeOpenOnly: true, link: `/admin/customers?customerId=${CUSTOMER_ID}&tab=comms` });
    expect(opts.metadata).toMatchObject({ triggerKey: 'sms_operational_followup', commitment_id: 'commit-1', doneWhen: 'promise_fulfilled' });
    expect(sentUpdates[0].bindings).toContain('n-fresh');
  });

  test('an open row rings again, and rises, only when the checked promise brings a text the row does not show (a customer alert)', async () => {
    await ring({ args: { joins: true } });
    expect(lastCall()[3]).toMatchObject({ dedupeOpenOnly: true, refreshOnDedupe: true, bumpOnRefresh: true });
    expect(lastCall()[3].ringOnRefresh()).toBe(true);
    // The closer's rewrite of the open row never rings.
    await ring({ args: { joins: true, refreshOnly: true } });
    expect(lastCall()[3].ringOnRefresh()).toBe(false);
  });

  test('email promise: same rule through the shared bell', async () => {
    await ring({ args: { sourceIdField: 'email_id', triggerKey: 'email_operational_followup' } });
    expect(lastCall()[3]).toMatchObject({ dedupeOpenOnly: true });
    expect(lastCall()[3].metadata).toMatchObject({ triggerKey: 'email_operational_followup' });
  });
});

describe('fitAction name shortening', () => {
  const { fitAction } = require('../services/admin-alert-names');
  const send = [(n) => `send ${n} the estimate`];
  test('a long name is cut at a word with an ellipsis', () => {
    expect(fitAction('Comms', 'Bartholomew-Alexander Montgomery-Featherstonehaugh', send)).toBe('send Bartholomew-Alexander… the estimate');
  });
  test('when even the first word does not fit it is cut and gets the ellipsis', () => {
    const action = fitAction('Comms', 'Bartholomew-Alexander-Montgomery-Featherstonehaugh-Smythe', send);
    expect(action).toMatch(/^send Bartholomew\S*… the estimate$/);
    expect(`Comms — ${action}`.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
  });
  test('a name that fits is left alone', () => {
    expect(fitAction('Comms', 'Albert Clark', send)).toBe('send Albert Clark the estimate');
  });
});

describe('payment_failed bell', () => {
  const { build } = TRIGGER_REGISTRY.payment_failed;

  test('the customer leads the headline and the link opens the invoice', () => {
    const built = build({ amount: 104.98, customerName: 'Albert Clark', customerId: 'c1', invoiceId: 'inv1', reason: 'Your card was declined.' });
    expect(built).toEqual({ title: "Billing — Albert Clark's $104.98 payment failed", body: 'Your card was declined.', detail: 'Your card was declined.', link: '/admin/invoices?invoice=inv1' });
    expect(built.title.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
  });

  test('with no invoice the link opens the customer, never the revenue list', () => {
    expect(build({ amount: 85, customerName: 'Albert Clark', customerId: 'c1' }).link).toBe('/admin/customers?customerId=c1');
    expect(build({ amount: 85 }).link).toBe('/admin/revenue');
  });

  test('an unnamed customer reads "a customer"; a long name is cut to fit', () => {
    expect(build({ amount: 85, customerName: 'customer', customerId: 'c1' }).title).toBe("Billing — a customer's $85.00 payment failed");
    expect(build({ amount: 1234.5, customerName: 'Bartholomew-Alexander Montgomery-Featherstonehaugh' }).title.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
  });

  test('a two-sentence reason gives a one-sentence why; the whole reason rides in detail', () => {
    const reason = 'Your card was declined. Please try a different card or contact your bank.';
    const built = build({ amount: 85, customerName: 'Albert Clark', customerId: 'c1', invoiceId: 'inv1', reason });
    expect(built.body).toBe('Your card was declined.');
    expect(built.detail).toBe(reason);
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    expect(() => composeAdminAlert({ area: 'Billing', action: 'x', why: built.body, severity: 'needs-you', link: built.link,
      subject: { type: 'invoice', id: 'inv1' }, doneWhen: 'invoice_followed_up', who: 'person' })).not.toThrow();
  });
});

describe('reservice_self_booked bell (owner 2026-10-05)', () => {
  const { build } = TRIGGER_REGISTRY.reservice_self_booked;
  const why = (built) => {
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    return composeAdminAlert({ area: 'Schedule', action: 'x', why: built.body, severity: 'needs-you', link: built.link,
      subject: { type: 'customer', id: 'c1' }, doneWhen: 'visit_closed', who: 'person' });
  };

  test('names the customer and the visit, quotes their words, links the customer', () => {
    const request = 'German roaches got into the house a few weeks ago, I treated with a gel bait over a couple of weeks and they seem to have resolved.';
    const built = build({ customerId: 'c1', name: 'Albert Clark', when: 'Thu, Oct 9 at 1:00 PM', pests: 'Roaches', request });
    expect(built.title).toBe("Schedule — read Albert Clark's re-service request");
    expect(built.body.startsWith('Roaches: “German roaches got into the house')).toBe(true);
    expect(built.body.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
    expect(built.detail).toBe(`Pests: Roaches\nVisit: Thu, Oct 9 at 1:00 PM\nRequest: ${request}`);
    expect(built.link).toBe('/admin/customers?customerId=c1');
    expect(() => why(built)).not.toThrow();
  });

  test('the row carries the structured parts: Schedule, needs-you, the visit, a person reads it', () => {
    expect(build({ customerId: 'c1', scheduledServiceId: 'v1', name: 'Albert Clark', request: 'ants' }).alert).toEqual({
      area: 'Schedule', severity: 'needs-you', subject: { type: 'visit', id: 'v1' }, doneWhen: 'visit_closed', who: 'person',
    });
    expect(build({ customerId: 'c1', name: 'Albert Clark' }).alert.subject).toEqual({ type: 'customer', id: 'c1' });
  });

  test('with the visit known, the link opens it on the schedule', () => {
    expect(build({ customerId: 'c1', scheduledServiceId: 'v1', serviceDate: '2026-10-09', name: 'Albert Clark', request: 'ants' }).link)
      .toBe('/admin/dispatch?tab=schedule&date=2026-10-09&appointment=v1');
  });

  test('a short name keeps the visit day in the headline', () => {
    const built = build({ customerId: 'c1', name: 'Al Day', when: 'Thu, Oct 9', request: 'ants' });
    expect(built.title).toBe("Schedule — read Al Day's re-service request for Thu, Oct 9");
    expect(built.title.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
  });

  test('no typed words says so, with the picked pests, and passes the rule', () => {
    const built = build({ customerId: 'c1', name: 'Albert Clark', pests: 'Ants' });
    expect(built.body).toBe('Picked ants and typed no description.');
    expect(build({ customerId: 'c1', name: 'Albert Clark' }).body).toBe('They typed no description of the problem.');
    expect(built.detail).toBeUndefined();
    expect(() => why(built)).not.toThrow();
  });

  test('a phone number or street address in the words is masked', () => {
    const built = build({ customerId: 'c1', name: 'Albert Clark', request: 'Call 941-555-0123, ants at 123 Palm Avenue' });
    expect(built.detail).not.toMatch(/555-0123|123 Palm Avenue/);
    expect(built.body).not.toMatch(/555-0123|123 Palm Avenue/);
    // The masked address reads "[address]", a bracket the rule refuses: the alert still
    // rings with every structured part kept and the broken rule stamped.
    expect(built.alert).toEqual(expect.objectContaining({ area: 'Schedule', severity: 'needs-you', who: 'person', ruleViolations: ['why_forbidden_token:bracket_tag'] }));
  });
});

describe('prepaid coverage bell', () => {
  const visit = { id: 'visit-1', customer_id: 'c1', service_date: '2026-10-06', service_type: 'Lawn Care' };

  test('names the customer and the date, and links the visit', () => {
    const copy = prepayCoverageCopy(visit, 'manual_series_stamp_missing', 'Albert Clark');
    expect(copy.title).toBe("Schedule — check Albert Clark's prepaid visit on Oct 6");
    expect(copy.why).toBe('A series payment covers it but the visit has no allocation; reconcile before billing.');
    expect(copy.link).toBe('/admin/dispatch?tab=schedule&date=2026-10-06&appointment=visit-1');
    expect(copy.detail).toContain('Reconcile the recorded payment');
    expect(copy.metadata).toMatchObject({ area: 'Schedule', subject: { type: 'visit', id: 'visit-1' }, doneWhen: 'coverage_reconciled' });
  });

  test('every issue has a one-sentence why inside the budget', () => {
    for (const issue of ['annual_coverage_unverified', 'manual_series_stamp_missing', 'manual_series_stamp_conflict']) {
      const copy = prepayCoverageCopy(visit, issue, 'Albert Clark');
      expect(copy.why.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
    }
  });

  test('copy the rule refuses keeps the structured fields; only the wording falls back', () => {
    const copy = prepayCoverageCopy(visit, 'manual_series_stamp_missing', 'Albert [Clark]');
    expect(copy.title).toBe('Prepaid coverage needs review for Albert [Clark] on Oct 6');
    expect(copy.link).toBe('/admin/dispatch?tab=schedule&date=2026-10-06&appointment=visit-1');
    expect(copy.metadata).toMatchObject({ area: 'Schedule', severity: 'needs-you', subject: { type: 'visit', id: 'visit-1' },
      doneWhen: 'coverage_reconciled', who: 'person' });
    expect(copy.metadata.ruleViolations).toEqual(expect.arrayContaining([expect.stringContaining('bracket_tag')]));
  });

  test('an unknown customer still gets a usable headline', () => {
    expect(prepayCoverageCopy(visit, 'annual_coverage_unverified', undefined).title).toBe("Schedule — check a customer's prepaid visit on Oct 6");
  });
});

describe('estimate accepted bell', () => {
  test('says who accepted what and the next step; keeps the full state in adminBody', () => {
    const payload = buildAcceptNotificationPayload({
      customerName: 'John Cowley', waveguardTier: 'Silver', monthlyTotal: 104.98, proposedMonthlyTotal: 92.4,
    });
    expect(payload.adminAction).toBe('John Cowley accepted Silver $104.98/mo');
    expect(payload.adminWhy).toBe('Next: send the invoice and check the first visit is booked; originally quoted $92.40/mo.');
    expect(payload.adminBody).toBe('Silver WaveGuard $104.98/mo (proposed at $92.40/mo) approved. Invoice follow-up needed.');
    expect(`Estimates — ${payload.adminAction}`.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
    expect(payload.adminWhy.length).toBeLessThanOrEqual(MAX_WHY_CHARS);
  });

  test('no price difference, no quoted note', () => {
    const payload = buildAcceptNotificationPayload({ customerName: 'John Cowley', waveguardTier: 'Gold', monthlyTotal: 89, proposedMonthlyTotal: 89,
      invoiceMode: true, invoiceLinkDelivered: true, invoicePayUrl: '/pay/x' });
    expect(payload.adminWhy).toBe('Pay link sent; nothing to do.');
  });

  test('an invoice that did not send says to send it', () => {
    const payload = buildAcceptNotificationPayload({ customerName: 'John Cowley', waveguardTier: 'Gold', monthlyTotal: 89, billByInvoice: true });
    expect(payload.adminWhy).toBe('Next: send the invoice yourself.');
  });

  test('one-time, prepay, commercial and termite accepts each say who and what', () => {
    expect(buildAcceptNotificationPayload({ customerName: 'John Cowley', treatAsOneTime: true, serviceLabel: 'Rodent Service', bookingUrl: '/book/x' }))
      .toMatchObject({ adminAction: 'John Cowley accepted Rodent Service', adminWhy: 'Booking link sent; wait for them to pick a time.' });
    expect(buildAcceptNotificationPayload({ customerName: 'John Cowley', treatAsOneTime: true, serviceLabel: 'Rodent Service' }).adminWhy)
      .toBe('Next: schedule the appointment.');
    expect(buildAcceptNotificationPayload({ customerName: 'John Cowley', waveguardTier: 'Bronze', billingTerm: 'prepay_annual', annualPrepayAmount: 660, prepayChargeOutcome: 'paid' }))
      .toMatchObject({ adminAction: 'John Cowley accepted Bronze annual prepay', adminWhy: 'Paid by card on file; nothing to do.' });
    // The amount rides along when it fits.
    expect(buildAcceptNotificationPayload({ customerName: 'Jo Cowley', waveguardTier: 'Bronze', billingTerm: 'prepay_annual', annualPrepayAmount: 660 }).adminAction)
      .toBe('Jo Cowley accepted Bronze annual prepay $660.00');
    expect(buildAcceptNotificationPayload({ customerName: 'John Cowley', waveguardTier: 'Commercial', monthlyTotal: 300 }))
      .toMatchObject({ adminAction: 'John Cowley accepted commercial $300.00/mo', adminWhy: 'Next: confirm the details and schedule the recurring visits.' });
    expect(buildAcceptNotificationPayload({ customerName: 'John Cowley', invoiceKind: 'annual_prepay_deferred', annualPrepayAmount: 1200 }))
      .toMatchObject({ adminAction: 'John Cowley accepted the termite plan', adminWhy: 'Waiting on their signature; nothing is billed yet.' });
  });

  test('a long name keeps the headline inside 60 characters', () => {
    const payload = buildAcceptNotificationPayload({ customerName: 'Bartholomew-Alexander Montgomery-Featherstonehaugh', waveguardTier: 'Silver', monthlyTotal: 104.98 });
    expect(`Estimates — ${payload.adminAction}`.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
  });

  test('a long one-time service name shortens the service label first so the customer full name stays intact', () => {
    const payload = buildAcceptNotificationPayload({
      customerName: 'Samira Alvarez',
      treatAsOneTime: true,
      serviceLabel: 'Bora-Care Wood Treatment Service',
    });
    expect(payload.adminAction).toContain('Samira Alvarez accepted ');
    expect(payload.adminAction).toContain('Bora-Care Wood');
    expect(`Estimates — ${payload.adminAction}`.length).toBeLessThanOrEqual(MAX_HEADLINE_CHARS);
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    expect(() => composeAdminAlert({
      area: 'Estimates',
      action: payload.adminAction,
      why: payload.adminWhy,
      severity: 'needs-you',
      link: '/admin/estimates?estimateId=e2',
      subject: { type: 'estimate', id: 'e2' },
      doneWhen: 'visit_booked',
      who: 'person',
    })).not.toThrow();
  });

  test('the composed alert passes the rule (composeAdminAlert throws under test on a breach)', () => {
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    const payload = buildAcceptNotificationPayload({ customerName: 'John Cowley', waveguardTier: 'Silver', monthlyTotal: 104.98, proposedMonthlyTotal: 92.4 });
    expect(composeAdminAlert({ area: 'Estimates', action: payload.adminAction, why: payload.adminWhy, severity: 'needs-you', link: '/admin/estimates?estimateId=e1',
      subject: { type: 'estimate', id: 'e1' }, doneWhen: 'estimate_followed_up', who: 'person' }).headline).toBe('Estimates — John Cowley accepted Silver $104.98/mo');
  });
});

// Codex r1 P2: severity and lifecycle follow the accept's outcome. An accept with nothing to do
// is an FYI row (needs-me leaves it out); only a real next step is needs-you, and its
// done-when is a name that already exists elsewhere (no new predicate).
describe('estimate accepted: severity follows the outcome', () => {
  const base = { customerName: 'John Cowley', waveguardTier: 'Silver', monthlyTotal: 104.98 };
  const needsYou = [
    ['payer invoice not delivered', { payerBilled: true, invoiceLinkDelivered: false }, 'invoice_followed_up'],
    ['commercial plan, office to schedule', { waveguardTier: 'Commercial' }, 'visit_booked'],
    ['commercial plan, pay link sent', { waveguardTier: 'Commercial', invoicePayUrl: '/pay/x' }, 'visit_booked'],
    ['recurring invoice not sent', { billByInvoice: true }, 'invoice_followed_up'],
    ['one-time invoice not sent', { billByInvoice: true, treatAsOneTime: true, serviceLabel: 'Rodent Service' }, 'invoice_followed_up'],
    ['one-time with no booking link or slot', { treatAsOneTime: true, serviceLabel: 'Rodent Service' }, 'visit_booked'],
    ['annual prepay, no invoice', { billingTerm: 'prepay_annual', annualPrepayAmount: 660 }, 'invoice_followed_up'],
    ['recurring fallthrough', {}, 'invoice_followed_up'],
  ];
  const nothingToDo = [
    ['termite signature pending', { invoiceKind: 'annual_prepay_deferred' }],
    ['payer invoice delivered', { payerBilled: true, invoiceLinkDelivered: true }],
    ['settled by credit', { invoiceSettledByCredit: true }],
    ['pay link going out (recurring)', { billByInvoice: true, invoiceMode: true, invoiceLinkDelivered: true }],
    ['pay link going out (one-time)', { billByInvoice: true, invoiceMode: true, invoiceLinkDelivered: true, treatAsOneTime: true, serviceLabel: 'Rodent Service' }],
    ['one-time appointment confirmed', { treatAsOneTime: true, serviceLabel: 'Rodent Service', reservationCommitted: true }],
    ['one-time booking link sent', { treatAsOneTime: true, serviceLabel: 'Rodent Service', bookingUrl: '/book/x' }],
    ['prepay paid by card', { billingTerm: 'prepay_annual', prepayChargeOutcome: 'paid' }],
    ['prepay paid by credit', { billingTerm: 'prepay_annual', prepayChargeOutcome: 'paid', prepayCoveredByCredit: true }],
    ['prepay bank processing', { billingTerm: 'prepay_annual', prepayChargeOutcome: 'processing' }],
    ['prepay outcome ambiguous', { billingTerm: 'prepay_annual', prepayChargeOutcome: 'ambiguous' }],
    ['prepay charge deferred', { billingTerm: 'prepay_annual', prepayChargeOutcome: 'deferred' }],
    ['prepay invoice created', { billingTerm: 'prepay_annual', invoiceMode: true, invoiceLinkDelivered: true }],
    ['setup fee deferred', { setupFeeDeferred: true }],
    ['invoice created, pay link sent', { invoiceMode: true, invoiceLinkDelivered: true }],
    ['invoice created, link not delivered', { invoiceMode: true, invoiceLinkDelivered: false }],
    ['after-visit billing, auto pay off', { afterVisitBilling: true, afterVisitDisabled: true }],
    ['after-visit billing, auto pay paused', { afterVisitBilling: true, afterVisitPaused: true }],
    ['after-visit billing', { afterVisitBilling: true }],
  ];

  test.each(needsYou)('a real next step is needs-you with an existing done-when: %s', (_name, over, doneWhen) => {
    const payload = buildAcceptNotificationPayload({ ...base, ...over });
    expect(payload.adminDoneWhen).toBe(doneWhen);
    expect(payload.adminWhy).toMatch(/[Nn]ext:/);
  });

  test.each(nothingToDo)('nothing to do carries no done-when: %s', (_name, over) => {
    const payload = buildAcceptNotificationPayload({ ...base, ...over });
    expect(payload.adminDoneWhen ?? null).toBeNull();
    expect(payload.adminWhy).not.toMatch(/Next:/);
  });

  // The route's own raise, with the real composer: severity from adminDoneWhen, fyiRow so the
  // bell still rings for every accept.
  const raise = (over) => {
    const payload = buildAcceptNotificationPayload({ ...base, ...over });
    return require('../services/admin-alert-compose').raiseAdminAlert('estimate', {
      area: 'Estimates', action: payload.adminAction, why: payload.adminWhy,
      severity: payload.adminDoneWhen ? 'needs-you' : 'fyi', link: '/admin/estimates?estimateId=e1',
      subject: { type: 'estimate', id: 'e1' }, doneWhen: payload.adminDoneWhen || 'already_done', who: 'person',
    }, { icon: '\u2705', bell: true, fyiRow: true, detail: payload.adminBody, metadata: { estimateId: 'e1' } });
  };

  test('a real next step rings a needs-you row', async () => {
    await raise({});
    const [, , , opts] = lastCall();
    expect(opts).toMatchObject({ bell: true, link: '/admin/estimates?estimateId=e1',
      metadata: { severity: 'needs-you', doneWhen: 'invoice_followed_up', subject: { type: 'estimate', id: 'e1' } } });
  });

  test('nothing to do still rings, as an FYI row that needs-me leaves out', async () => {
    await raise({ billingTerm: 'prepay_annual', prepayChargeOutcome: 'paid' });
    const [, title, body, opts] = lastCall();
    expect(title).toBe('Estimates — John Cowley accepted Silver annual prepay');
    expect(body).toBe('Paid by card on file; nothing to do.');
    expect(opts).toMatchObject({ bell: true, metadata: { severity: 'fyi', doneWhen: 'already_done' } });
  });
});
