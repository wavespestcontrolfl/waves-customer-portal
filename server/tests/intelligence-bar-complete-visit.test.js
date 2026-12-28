/**
 * IB complete_visit (owner ruling 2026-12-24): today's regular pest visits and pest re-services behind a card, office logins,
 * dark behind GATE_IB_COMPLETE_VISIT. The completion itself is mocked here; intelligence-bar-complete-visit-postgres.test.js
 * runs the real one. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require('../models/db');
const PestRecap = require('../services/pest-recap');
const Completion = require('../services/complete-scheduled-service');
const { etDateString } = require('../utils/datetime-et');
const { executeCompleteVisitTool } = require('../services/intelligence-bar/complete-visit-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const ID = '00000000-0000-4000-8000-00000000f501';
const INPUT = {
  appointment_id: ID,
  products: [{ name: 'suspend', amount: 4, unit: 'oz', method: 'perimeter_spray' }],
  areas: ['Outside'],
  report: 'Treated the outside of the home for ants.',
};
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
const DONE = { success: true, completionSmsStatus: 'sent', invoiceId: 'inv-1', invoiceStatus: 'sent', invoiceTotal: 107 };
const INVOICE = { found: true, prediction: 'confident', will_invoice: true, collection: 'invoice', total: 107, tax: { total: 107 }, lines: [{ description: 'Quarterly Pest Control', amount: 100 }], discounts: [], notes: [] };
let row; let ctx; let profile; let bill; let asks; let tables; let complete;

const preview = (extra = {}, context = OFFICE) => executeCompleteVisitTool('complete_visit', { ...INPUT, ...extra }, context);
const confirm = (card, context = OFFICE, extra = {}) => executeCompleteVisitTool('complete_visit', { ...INPUT, ...extra, confirmed: true, _verified_complete_visit_version: JSON.parse(JSON.stringify(card._version)) }, context);
const { plainCard } = require('../services/intelligence-bar/plain-card');
const contract = (card) => buildContract({ toolName: 'complete_visit', params: INPUT, preview: card });
const cardText = (card) => contract(card).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.restoreAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_COMPLETE_VISIT = 'true';
  row = { id: ID, visit_id: null, technician_id: 't1', status: 'on_site', scheduled_date: etDateString(), customer_id: 'c1', service_type: 'Quarterly Pest Control' };
  ctx = {
    ok: true,
    eligible: true,
    existingRecord: null,
    products: [{ id: 'p1', name: 'Suspend SC', formulation: 'SC' }, { id: 'p2', name: 'Advion Ant Gel', formulation: 'gel' }],
    service: { id: ID, customerId: 'c1', customerName: 'Pat Tester', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly', scheduledDate: row.scheduled_date, propertyId: 'prop1', catalogServiceId: 's1', address: { line1: '1 Fixture St' }, hasPhone: true, isCallback: false, isRecurring: true },
  };
  profile = { category: 'pest_control', serviceKey: 'pest_general_quarterly', companions: [], completionMode: 'service_report', deliveryMode: 'auto_send' };
  bill = { ...INVOICE };
  asks = { ok: true, items: [] };
  tables = {};
  db.mockImplementation((table) => {
    const q = {};
    for (const m of ['where', 'whereNotIn', 'orderBy']) q[m] = () => q;
    q.first = async () => (table === 'scheduled_services' ? row && { ...row } : tables[table]);
    q.select = async () => tables[table] || [];
    return q;
  });
  jest.spyOn(PestRecap, 'buildRecapContext').mockImplementation(async () => ctx);
  jest.spyOn(PestRecap, 'resolveEligibility').mockImplementation(async () => ({ ok: true, profile }));
  jest.spyOn(PestRecap, 'serviceHasLinkedProject').mockResolvedValue(false);
  jest.spyOn(require('../services/visit-groups'), 'liveMemberSnapshot').mockResolvedValue([{ id: ID }, { id: 'other' }]);
  jest.spyOn(require('../services/staged-service-completion'), 'findActiveHoldForService').mockResolvedValue(null);
  jest.spyOn(require('../services/closeout-bill-preview'), 'previewCloseoutBill').mockImplementation(async () => bill);
  jest.spyOn(require('../services/reservice-asks'), 'gatherReserviceAsks').mockImplementation(async () => asks);
  jest.spyOn(require('../config/feature-gates'), 'reserviceAsksLive').mockReturnValue(true);
  complete = jest.spyOn(Completion, 'completeScheduledService').mockResolvedValue({ status: 200, body: { ...DONE } });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_COMPLETE_VISIT; });

function makeReservice() {
  ctx.service = { ...ctx.service, serviceKey: 'pest_re_service', serviceType: 'Pest Control Re-Service', isRecurring: false };
  row.service_type = 'Pest Control Re-Service';
  profile.serviceKey = 'pest_re_service';
  bill = { found: true, prediction: 'confident', will_invoice: false, reason: 'nothing bills (free visit)' };
}

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('complete_visit');
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('complete_visit')).toBe(true);
  const card = await preview();
  expect(OwnerDirect.executesWithoutCard('complete_visit', INPUT, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await executeCompleteVisitTool('complete_visit', { ...INPUT, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, {})).toMatchObject({ code: 'permission_denied' });
  expect(await preview({}, { isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_COMPLETE_VISIT = 'false';
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(complete).not.toHaveBeenCalled();
});

test('the card lists the product and amount, the report word for word, the text, the review ask and the bill', async () => {
  const card = await preview();
  const text = cardText(card);
  expect(text).toMatch(/Completes Quarterly Pest Control for Pat Tester/);
  expect(text).toMatch(/Suspend SC: 4 fl oz, perimeter spray/);
  expect(text).toMatch(/Treated: Outside/);
  expect(text).toMatch(/“Treated the outside of the home for ants\.”/);
  expect(text).toMatch(/Texts the customer their report with a pay link/);
  expect(text).toMatch(/Google review/);
  expect(text).toMatch(/Makes an invoice for \$107\.00 for the customer to pay/);
  expect(text).not.toMatch(/Check the amount/);
  expect(contract(card)).toMatchObject({ notifies_customer: true, irreversible: true });
  expect(complete).not.toHaveBeenCalled();
});

test('the card says when the saved card is charged, when nothing bills, when there is no phone, and when an amount looks wrong', async () => {
  bill = { ...INVOICE, collection: 'auto_charge_eligible' };
  expect(cardText(await preview())).toMatch(/charges the saved card if Auto Pay allows it/);
  expect(cardText(await preview())).not.toMatch(/pay link/);
  bill = { found: true, prediction: 'confident', will_invoice: false, reason: 'covered by monthly membership dues' };
  ctx.service.hasPhone = false;
  const text = cardText(await preview({ products: [{ ...INPUT.products[0], amount: 900, unit: 'gal' }] }));
  expect(text).toMatch(/No invoice or charge: covered by monthly membership dues/);
  expect(text).toMatch(/No phone number on file/);
  expect(text).toMatch(/Check the amount: 900 gal of Suspend SC/);
});

test('the plain card shows every product, the exact report, the messages, the bill and any amount to check, uncut', async () => {
  ctx.products = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, name: `Fixture ${'abcdefghijkl'[i]}${i}x`, formulation: 'SC' }));
  const products = ctx.products.map((product, i) => ({ name: product.name, amount: i === 11 ? 900 : 2, unit: 'gal', method: 'spot_treatment' }));
  const card = await preview({ products });
  const plain = plainCard({ toolName: 'complete_visit', params: { ...INPUT, products }, preview: card, contract: contract(card) });
  expect(plain).toMatchObject({ title: 'Complete Pat Tester\'s quarterly pest control visit?', quote: INPUT.report, button: 'Complete visit' });
  expect(plain.rows.map((r) => r.label)).toEqual(ctx.products.map((product) => product.name));
  const lines = plain.lines.join('\n');
  expect(lines).toMatch(/Texts the customer their report with a pay link/);
  expect(lines).toMatch(/Google review/);
  expect(lines).toMatch(/Makes an invoice for \$107\.00/);
  expect(lines).toMatch(/Check the amount: 900 gal of Fixture l11x/);
  expect(plain.warnings).toContain("This can't be undone.");
});

test('the card says so when the online report may reword the text', async () => {
  const lines = async () => { const card = await preview(); return plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) }).lines.join('\n'); };
  expect(await lines()).not.toMatch(/reword/);
  process.env.PEST_VISIT_SUMMARY_NARRATIVE = 'true';
  try { expect(await lines()).toMatch(/The online report may reword that text/); } finally { delete process.env.PEST_VISIT_SUMMARY_NARRATIVE; }
});

test('the areas and methods offered are the pest sheet’s own', () => {
  const { COMPLETE_VISIT_TOOLS } = require('../services/intelligence-bar/complete-visit-tools');
  const Voice = require('../services/fast-complete-voice-fill');
  const { areas, products } = COMPLETE_VISIT_TOOLS[0].input_schema.properties;
  expect(areas.items.enum).toEqual([...Voice.PEST_SHEET_AREAS]);
  expect([...products.items.properties.method.enum].sort()).toEqual([...Voice.PEST_SHEET_PRODUCT_METHODS].sort());
});

test('asks for everything that was not said, and never fills any of it in', async () => {
  expect(await preview({ products: [], areas: [], report: '' })).toMatchObject({ code: 'missing_details', missing: [expect.stringMatching(/which products/), expect.stringMatching(/where/), expect.stringMatching(/what was done/)] });
  expect((await preview({ products: [{ name: 'Suspend SC' }] })).missing).toEqual([
    'how much Suspend SC', 'the unit for Suspend SC (tsp, fl oz, gal)', expect.stringMatching(/^how Suspend SC was applied/),
  ]);
  expect((await preview({ products: [{ ...INPUT.products[0], amount: 0 }] })).missing).toEqual(['how much Suspend SC']);
  expect((await preview({ products: [{ ...INPUT.products[0], unit: 'lb' }] })).missing).toEqual([expect.stringMatching(/^the unit for Suspend SC/)]);
});

test('a product name that fits two products, or none, is asked about', async () => {
  ctx.products.push({ id: 'p3', name: 'Suspend PolyZone Concentrate', formulation: 'SC' });
  expect((await preview()).missing).toEqual(['which "suspend": Suspend SC, Suspend PolyZone Concentrate']);
  expect((await preview({ products: [{ ...INPUT.products[0], name: 'Termidor' }] })).missing).toEqual([expect.stringMatching(/no product in Inventory/)]);
  expect(await preview({ products: [{ ...INPUT.products[0], name: 'suspend sc' }] })).toMatchObject({ preview: true });
});

test('refuses the same product twice and a report a customer can’t be sent', async () => {
  expect(await preview({ products: [INPUT.products[0], INPUT.products[0]] })).toMatchObject({ code: 'duplicate_product' });
  expect(await preview({ report: 'The home is now guaranteed pest free and safe.' })).toMatchObject({ code: 'report_wording' });
  expect(await preview({ report: 'Treated outside. The gate code is 4321.' })).toMatchObject({ code: 'report_wording' });
});

test.each([
  ['not found', () => { row = null; }, 'not_found'],
  ['already finished', () => { row.status = 'completed'; }, 'already_finished'],
  ['on another day', () => { row.scheduled_date = '2027-01-05'; }, 'not_today'],
  ['with no customer', () => { row.customer_id = null; }, 'no_customer'],
  ['of another kind', () => { ctx.eligible = false; }, 'wrong_visit_type'],
  ['that is one-time', () => { ctx.service.isRecurring = false; }, 'wrong_visit_type'],
  ['that is a combination', () => { profile.serviceKey = 'pest_rodent_quarterly'; }, 'wrong_visit_type'],
  ['labeled as another line', () => { row.service_type = 'Lawn Care'; }, 'wrong_visit_type'],
  ['with a companion form', () => { profile.companions = [{ type: 'x' }]; }, 'wrong_visit_type'],
  ['kept internal', () => { profile.deliveryMode = 'internal_only'; }, 'wrong_visit_type'],
  ['with a record', () => { ctx.existingRecord = { id: 'r1' }; }, 'has_record'],
  ['that shares its stop', () => { row.visit_id = 'v1'; }, 'grouped'],
  ['being completed', () => require('../services/staged-service-completion').findActiveHoldForService.mockResolvedValue({ id: 'h' }), 'completing'],
  ['with a retention offer the bill preview leaves out', () => { tables.retention_offers = { id: 'o' }; }, 'bill_uncertain'],
  ['with a card hold', () => { tables.estimate_card_holds = { id: 'h' }; }, 'card_hold'],
  ['with extra treatments', () => { tables.scheduled_service_addons = [{ id: 'a1', service_name: 'Mosquito Treatment' }]; }, 'extra_treatments'],
  ['on a project', () => PestRecap.serviceHasLinkedProject.mockResolvedValue(true), 'project'],
  ['already invoiced', () => { bill = { found: true, prediction: 'confident', will_invoice: false, existing_invoice: { id: 'i' } }; }, 'already_invoiced'],
  ['with an uncertain bill', () => { bill = { found: true, prediction: 'uncertain', will_invoice: null }; }, 'bill_uncertain'],
  ['whose card charge can’t be told', () => { bill = { ...INVOICE, collection: 'uncertain' }; }, 'bill_uncertain'],
  ['whose tax can’t be told', () => { bill = { ...INVOICE, tax: null }; }, 'bill_uncertain'],
])('refuses a visit %s, also when it became so after the card', async (_name, change, code) => {
  const card = await preview();
  expect(card.preview).toBe(true);
  change();
  expect(await preview()).toMatchObject({ code });
  expect(await confirm(card)).toMatchObject({ code, preview_changed: true });
  expect(complete).not.toHaveBeenCalled();
});

test('refuses when the bill, the technician or the property changed after the card', async () => {
  const card = await preview();
  bill = { ...INVOICE, total: 120 };
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
  bill = { ...INVOICE };
  row.technician_id = 't2';
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
  row.technician_id = 't1';
  ctx.service.propertyId = 'prop2';
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
  expect(complete).not.toHaveBeenCalled();
});

test('confirm completes once, with the sheet’s body, the visit pinned and one key per card', async () => {
  const card = await preview({ products: [{ ...INPUT.products[0], amount: 3, unit: 'tsp' }], pests: ['Ants'] });
  const extra = { products: [{ ...INPUT.products[0], amount: 3, unit: 'tsp' }], pests: ['Ants'] };
  expect(await confirm(card, OFFICE, extra)).toMatchObject({ success: true, note: 'The visit is completed. The report was texted to the customer. The invoice is sent, with $107.00 due.' });
  expect(complete).toHaveBeenCalledTimes(1);
  const call = complete.mock.calls[0][0];
  expect(call).toMatchObject({ serviceId: ID, actor: { techRole: 'admin', technicianId: 'staff-1' } });
  expect(call.body).toEqual({
    visitOutcome: 'completed',
    expectedVisit: { propertyId: 'prop1', customerId: 'c1', catalogServiceId: 's1', serviceType: 'Quarterly Pest Control', scheduledDate: row.scheduled_date, address: { line1: '1 Fixture St' }, isCallback: false, isRecurring: true, technicianId: 't1' },
    products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', targets: ['Ants'], totalAmount: 0.5, amountUnit: 'fl_oz', applicationArea: 'Outside' }],
    areasServiced: ['Outside'],
    technicianNotes: INPUT.report,
    customerRecap: INPUT.report,
    sendCompletionSms: true,
    includePayLink: true,
    requestReview: true,
  });
  await confirm(card, OFFICE, extra);
  expect(complete.mock.calls[1][0].idempotencyKey).toBe(call.idempotencyKey);
  expect(call.idempotencyKey.length).toBeLessThanOrEqual(120);
});

describe('a re-service', () => {
  const ITEMS = [{ id: 'booking:1', source: 'request_form', text: 'Ants in the kitchen' }, { id: 'sms:2', source: 'text', text: 'Also a wasp nest' }];
  const ANSWERS = [{ item_id: 'booking:1', answer: 'treated', products: ['suspend'] }, { item_id: 'sms:2', answer: 'not_today', reason: 'Needs a ladder' }];
  beforeEach(makeReservice);

  test('never gets a pay link, and asks how each thing the customer reported was handled', async () => {
    asks = { ok: true, items: ITEMS };
    expect(await preview({ customer_answers: [ANSWERS[0]] })).toMatchObject({ code: 'missing_answers', customer_reported: [{ item_id: 'sms:2', customer_said: 'Also a wasp nest' }] });
    const card = await preview({ customer_answers: ANSWERS });
    expect(card._version.body).toMatchObject({
      includePayLink: false,
      reserviceAnswers: { items: [{ itemId: 'booking:1', answer: 'treated', productIds: ['p1'] }, { itemId: 'sms:2', answer: 'not_today', reason: 'Needs a ladder' }] },
    });
    const text = cardText(card);
    expect(text).toMatch(/Customer reported “Ants in the kitchen”: treated with suspend/);
    expect(text).toMatch(/Customer reported “Also a wasp nest”: not today \(Needs a ladder\)/);
    expect(text).toMatch(/No invoice or charge: nothing bills/);
  });

  test('refuses an answer the completion would refuse, and a new report from the customer after the card', async () => {
    asks = { ok: true, items: ITEMS };
    expect(await preview({ customer_answers: [{ ...ANSWERS[0], products: ['Advion'] }, ANSWERS[1]] })).toMatchObject({ code: 'answer_invalid' });
    const card = await preview({ customer_answers: ANSWERS });
    asks = { ok: true, items: [...ITEMS, { id: 'sms:3', source: 'text', text: 'And roaches' }] };
    expect(await confirm(card, OFFICE, { customer_answers: ANSWERS })).toMatchObject({ code: 'missing_answers', preview_changed: true });
    asks = { ok: true, items: [{ ...ITEMS[0], text: 'Wasps in the attic' }, ITEMS[1]] };
    expect(await confirm(card, OFFICE, { customer_answers: ANSWERS })).toMatchObject({ code: 'preview_changed', preview_changed: true });
    asks = { ok: false, reason: 'not_found' };
    expect(await preview({ customer_answers: ANSWERS })).toMatchObject({ code: 'unreadable' });
    expect(complete).not.toHaveBeenCalled();
  });
});

test.each([
  [{ completionSmsStatus: 'deferred' }, /queued for the next texting hours/],
  [{ completionSmsStatus: 'blocked' }, /did NOT go out/],
  [{ completionSmsStatus: 'failed' }, /did NOT go out/],
  [{ completionSmsStatus: 'no_phone' }, /no phone number/],
  [{ invoiceId: null }, /No invoice was made/],
  [{ invoiceStatus: 'paid', invoiceTotal: 0 }, /The invoice is paid\.$/],
  [{ completionAdvisories: ['Suspend SC: stock is now below zero.'] }, /^(?!.*below zero)/],
])('the answer says what the completion itself reported: %j', async (body, words) => {
  complete.mockResolvedValue({ status: 200, body: { ...DONE, ...body } });
  expect(await confirm(await preview())).toMatchObject({ success: true, note: expect.stringMatching(words) });
});

test('a refusal is a failure in the completion’s words; trouble after it completed is unknown, never failed', async () => {
  const card = await preview();
  complete.mockResolvedValueOnce({ status: 409, body: { error: 'This visit changed.', code: 'visit_identity_changed' } });
  expect(await confirm(card)).toMatchObject({ failed: true, error: 'The visit was not completed: This visit changed.' });
  complete.mockRejectedValueOnce(new Error('connection lost'));
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_completed' });
  complete.mockImplementationOnce(async () => { row.status = 'completed'; return { status: 503, body: { error: 'Side effects did not finish' } }; });
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
  row.status = 'on_site';
  complete.mockImplementationOnce(async () => { db.mockImplementation(() => { throw new Error('gone'); }); throw new Error('lost'); });
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
});

describe('the card read out in the glasses', () => {
  const aloud = async (extra) => { const card = await preview(extra); return plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) }).aloud; };

  test('says who, every product and amount, the report, what is sent and the bill, then how to say yes', async () => {
    expect(await aloud()).toBe('Finish Quarterly Pest Control for Pat Tester. 4 fluid ounces of Suspend SC, perimeter spray. Treated outside. '
      + 'The report says: Treated the outside of the home for ants. It goes to the customer by text with a pay link, maybe by email too, and a review ask if one is due. '
      + 'The bill is $107.00, before any credit on file. It is for the customer to pay. Press twice to finish and send.');
  });
  test.each([
    ['a card that will be charged', () => { bill.collection = 'auto_charge_eligible'; }, 'It charges the saved card if Auto Pay allows it.'],
    ['another payer', () => { bill.collection = 'payer'; }, 'It goes to the company that pays for them.'],
    ['no bill', () => { bill = { found: true, prediction: 'confident', will_invoice: false, collection: null, reason: 'Covered', notes: [] }; }, 'No bill.'],
    ['no phone number', () => { ctx.service.hasPhone = false; }, 'no text goes out. The report may still be emailed'],
  ])('names %s', async (_label, change, words) => {
    change();
    expect(await aloud()).toContain(words);
  });
  test('a product over its visit limit, or a card too long to hear, has no words for the ear', async () => {
    jest.spyOn(Completion, 'exceedsVisitLimit').mockReturnValueOnce(true);
    expect(await aloud()).toBeUndefined();
    expect(await aloud({ report: 'Treated the outside of the home for ants. '.repeat(12) })).toBeUndefined();
  });
  test('a report text that did not go out is said after the press', async () => {
    const card = await preview();
    expect(await confirm(card)).not.toHaveProperty('aloud');
    complete.mockResolvedValue({ status: 200, body: { ...DONE, completionSmsStatus: 'failed' } });
    expect((await confirm(card)).aloud).toMatch(/did not go out/);
  });
  test('a bill that was read out but never made is said after the press; a visit with no bill says nothing', async () => {
    complete.mockResolvedValue({ status: 200, body: { ...DONE, invoiceId: null, invoiceStatus: null, invoiceTotal: null } });
    expect((await confirm(await preview())).aloud).toBe('The visit is finished, but no invoice was made. Look at your phone.');
    bill = { found: true, prediction: 'confident', will_invoice: false, collection: null, reason: 'Covered', notes: [] };
    expect(await confirm(await preview())).not.toHaveProperty('aloud');
  });
});
