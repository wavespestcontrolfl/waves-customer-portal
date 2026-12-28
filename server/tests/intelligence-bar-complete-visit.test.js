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
  const Lines = require('../services/intelligence-bar/complete-visit-lines');
  expect([...Lines.PEST.methods].sort()).toEqual([...Voice.PEST_SHEET_PRODUCT_METHODS].sort());
  const lawn = require('../services/lawn-reservice-fast-context').lawnMethodChoices().map((choice) => choice.value);
  expect(lawn).toEqual(expect.arrayContaining(Lines.LAWN_RESERVICE.methods));
  expect(new Set(products.items.properties.method.enum)).toEqual(new Set([Lines.PEST, Lines.TREE_SHRUB, Lines.LAWN_RESERVICE].flatMap((line) => line.methods)));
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

describe('tree & shrub visits and lawn re-services', () => {
  const Tree = require('../services/tree-shrub-fast-context');
  const Lawn = require('../services/lawn-reservice-fast-context');
  let short; let away;
  const spray = (over) => ({ areas: undefined, pests: ['scale'], products: [{ name: 'Talstar', amount: 6, unit: 'fl_oz', method: 'foliar_spray', ...over }], report: 'Sprayed the shrubs for scale.' });

  beforeEach(() => {
    process.env.GATE_IB_COMPLETE_TREE_LAWN = 'true';
    away = jest.spyOn(require('../services/away-watch'), 'visitInAwayWatchWindow').mockResolvedValue(false);
    row.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    profile = { ...profile, category: 'tree_shrub', serviceKey: 'tree_shrub_6week' };
    short = { ok: true, eligible: true, reason: null, bedSqft: 900, lawnSqft: 5200, lawnSqftEstimated: true,
      service: { ...ctx.service, serviceKey: 'tree_shrub_6week', serviceType: row.service_type },
      products: [
        { id: 't1', name: 'Talstar', formulation: 'SC', irac_group: '3A', tsFlags: { needsIracFrac: true } },
        { id: 't2', name: 'LESCO 13-0-13', formulation: 'granular', tsFlags: {} },
        { id: 't3', name: 'Palm Shot', formulation: 'SC', tsFlags: { injection: true } },
        { id: 't4', name: 'NutriRoot', formulation: 'SC', tsFlags: { nutriRoot: true } },
        { id: 't5', name: 'Horticultural Oil', formulation: 'SC', tsFlags: { needsIracFrac: true } },
      ] };
    jest.spyOn(Tree, 'buildTreeShrubFastContext').mockImplementation(async () => short);
    jest.spyOn(Lawn, 'buildLawnReserviceFastContext').mockImplementation(async () => short);
  });
  afterEach(() => { delete process.env.GATE_IB_COMPLETE_TREE_LAWN; });
  const lawnVisit = () => {
    row.service_type = 'Lawn Care Re-Service';
    profile = { ...profile, category: 'lawn_care', serviceKey: 'lawn_re_service' };
    short.service = { ...short.service, serviceKey: 'lawn_re_service', serviceType: row.service_type, isRecurring: false };
  };

  test('a tree & shrub visit completes as its own sheet does, without asking for areas', async () => {
    const card = await preview(spray());
    expect(card).toMatchObject({ preview: true, products: [{ name: 'Talstar', amount: '6 fl oz', method: 'foliar spray' }], areas: [], pests: [], pay_link: true });
    expect(cardText(card)).not.toMatch(/Treated:/);
    await confirm(card, OFFICE, spray());
    expect(complete.mock.calls[0][0].body).toMatchObject({
      structuredFindings: { type: 'tree_shrub', values: { irac_frac_logged: 'Yes' } }, customerRecap: 'Sprayed the shrubs for scale.',
      products: [{ productId: 't1', applicationMethod: 'foliar_spray', totalAmount: 6, amountUnit: 'fl_oz' }], requestReview: true, reviewTiming: 'auto',
    });
  });

  test('a rotation the app could not check is left unanswered, never claimed', async () => {
    const values = async (over) => (await preview(spray(over)))._version.body.structuredFindings.values;
    expect(await values({ name: 'Horticultural Oil' })).toEqual({});
    short.warningsUnavailable = true;
    expect(await values()).toEqual({});
  });

  test('a lawn re-service asks for the square feet where the method needs them, and names the size on file', async () => {
    lawnVisit();
    expect((await preview(spray({ method: 'broadcast_spray' }))).missing).toEqual(['how many square feet got Talstar (the estimated lawn size is 5,200)']);
    expect(await preview(spray({ method: 'spot_treatment' }))).toMatchObject({ preview: true });
    const card = await preview(spray({ method: 'broadcast_spray', sqft: 5200 }));
    expect(card.products[0].method).toBe('broadcast spray over 5,200 square feet');
    expect(card._version.body).toMatchObject({ structuredFindings: { type: 'one_time_lawn_treatment', values: {} }, wrapUpReviewAsk: true, products: [{ areaValue: 5200, areaUnit: 'sqft' }] });
    expect(plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) }).aloud)
      .toMatch(/^Finish Lawn Care Re-Service for Pat Tester\. 6 fluid ounces of Talstar, broadcast spray over 5,200 square feet\. The report says/);
  });

  test('13-0-13 asks for its bed square feet; a perimeter spray is not a way on this sheet', async () => {
    expect((await preview(spray({ name: 'LESCO 13-0-13', unit: 'lb', method: 'granular_broadcast' }))).missing).toEqual(['how many square feet got LESCO 13-0-13 (the saved bed size is 900)']);
    expect((await preview(spray({ method: 'perimeter_spray' }))).missing).toEqual([expect.stringMatching(/^how Talstar was applied \(foliar spray, soil drench, granular broadcast\)/)]);
  });

  test.each([
    ['an injection', () => ({ name: 'Palm Shot' }), 'own_questions'],
    ['NutriRoot', () => ({ name: 'NutriRoot' }), 'own_questions'],
    ['a visit that needs Away Watch photos', () => { away.mockResolvedValue(true); }, 'wrong_visit_type'],
    ['a visit its sheet would not take', () => { short = { ok: true, eligible: false, reason: 'has_companions', service: short.service }; }, 'wrong_visit_type'],
    ['products that could not be read', () => { short = { ok: true, eligible: false, reason: 'catalog_unavailable', service: short.service }; }, 'unreadable'],
    ['a visit with a record', () => { tables.service_records = { id: 'r1' }; }, 'has_record'],
    ['a one-time visit', () => { short.service.isRecurring = false; }, 'wrong_visit_type'],
    ['the switch off', () => { delete process.env.GATE_IB_COMPLETE_TREE_LAWN; ctx.eligible = false; }, 'wrong_visit_type'],
  ])('%s goes to its own sheet', async (_label, change, code) => {
    expect(await preview(spray(change()))).toMatchObject({ code });
    expect(complete).not.toHaveBeenCalled();
  });
});

test('a product can carry nothing past the card: extra fields in the call never reach the completion', async () => {
  const plain = await preview();
  const tank = { productId: 'other', totalAmount: 99, applicationMethod: 'bait_placement', sprayedGallons: 40 };
  const extra = await preview({ products: INPUT.products.map((product) => ({ ...product, tank, row: { id: 'other' }, totalAmount: 99 })) });
  expect(plain.preview).toBe(true);
  expect(extra._version.body).toEqual(plain._version.body);
  expect(extra.products).toEqual(plain.products);
});

describe('rodent trapping and mosquito visits', () => {
  const Short = require('../services/termite-treatment-fast-context');
  const FROM_BEFORE = new Date(Date.now() - 5 * 86400000);
  let short;
  const say = (over) => ({ areas: undefined, pests: undefined, products: undefined, report: 'Checked the attic.', ...over });
  const bodyOf = async (over) => (await preview(say(over)))._version.body;

  beforeEach(() => {
    process.env.GATE_IB_COMPLETE_TRAP_MOSQUITO = 'true';
    jest.spyOn(require('../services/away-watch'), 'visitInAwayWatchWindow').mockResolvedValue(false);
    jest.spyOn(Short, 'buildRodentTrappingFastContext').mockImplementation(async () => short);
    jest.spyOn(Short, 'buildMosquitoFastContext').mockImplementation(async () => short);
  });
  afterEach(() => { delete process.env.GATE_IB_COMPLETE_TRAP_MOSQUITO; });

  const visit = (serviceKey, serviceType, category, more) => {
    row.service_type = serviceType;
    profile = { ...profile, category, serviceKey };
    short = { ok: true, eligible: true, reason: null, service: { ...ctx.service, serviceKey, serviceType, isRecurring: false }, ...more };
  };
  const trapping = (more) => visit('rodent_trapping', 'Rodent Trapping Service', 'rodent', { trapsOut: false, ...more });
  const mosquito = (more) => visit('mosquito_monthly', 'Monthly Mosquito Control Service', 'mosquito', { typed: false, mix: 'start', products: [
    { id: 'm1', name: 'Suspend Polyzone', formulation: 'SC' }, { id: 'm2', name: 'Tekko Pro IGR', inventory_unit: 'fl_oz' },
    { id: 'm3', name: 'Summit Mosquito Dunk Tablets', formulation: 'tablet' }], ...more });
  const mapped = (created = FROM_BEFORE) => { tables.termite_stations = [1, 2, 3].map((n) => ({ id: `s${n}`, station_number: n, created_at: created })); };

  test('a first trapping visit asks only for the traps set, and says so in the glasses', async () => {
    trapping();
    expect((await preview(say())).missing).toEqual(['how many traps were set']);
    const card = await preview(say({ traps: { set: 8, rodent: 'Roof rat', caught: 0, actions: ['Traps reset'] } }));
    expect(card._version.body).toMatchObject({ products: [], structuredFindings: { type: 'rodent_trapping', values: { species: 'Roof rat', trap_visit_type: 'Initial setup', traps_checked: '8' } } });
    expect(card._version.body.structuredFindings.values).not.toHaveProperty('captures');
    expect(card._version.body.structuredFindings.values).not.toHaveProperty('trap_actions');
    expect(plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) }).aloud)
      .toMatch(/^Finish Rodent Trapping Service for Pat Tester\. 8 traps set for roof rat\. They come out of stock\. The report says/);
  });

  test('a trap check with no map records what was checked, caught and taken off the truck', async () => {
    trapping({ trapsOut: true });
    expect((await preview(say({ traps: { checked: 8 } }))).missing).toEqual(['how many rodents were caught']);
    const body = await bodyOf({ traps: { checked: 8, caught: 0, actions: ['Traps reset'], from_truck: 2 } });
    expect(body).toMatchObject({ trapsUsed: 2, structuredFindings: { values: { species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '0', trap_actions: 'Traps reset' } } });
    expect(body).not.toHaveProperty('termiteStations');
    expect((await preview(say({ traps: { checked: 8, caught: 1, caught_in: [4] } }))).counted[0]).toBe('8 traps checked, 1 caught');
  });

  test('with no earlier visit on file, traps he checked, caught in or brought back are still a check, never a setup', async () => {
    trapping();
    const back = await bodyOf({ traps: { checked: 3, caught: 0, from_truck: -3 } });
    expect(back).toMatchObject({ trapsUsed: -3, structuredFindings: { values: { trap_visit_type: 'Follow-up check', traps_checked: '3' } } });
    expect((await bodyOf({ traps: { checked: 8, caught: 0 } })).structuredFindings.values.trap_visit_type).toBe('Follow-up check');
    const missing = async (traps) => (await preview(say({ traps }))).missing;
    expect(await missing({ set: 3, from_truck: -3 })).toEqual(['how many traps were checked', 'how many rodents were caught']);
    expect(await missing({ caught: 1 })).toEqual(['how many traps were checked']);
    expect(await missing({ checked: 8, caught: 0, set: 2 })).toEqual(['how many new traps came off the truck']);
  });

  test('traps on the map: the numbers have to add up before a card is made', async () => {
    trapping(); mapped();
    const missing = async (traps) => (await preview(say({ traps }))).missing;
    expect(await missing({ checked: 2, caught: 0 })).toEqual(['which trap numbers they could not reach (the map has 3 traps)']);
    expect(await missing({ checked: 3, caught: 1 })).toEqual(['which trap numbers caught something']);
    expect(await missing({ checked: 3, caught: 1, caught_in: [9] })).toEqual(['which traps: the map has no trap 9']);
    expect(await missing({ checked: 3, caught: 0, caught_in: [1] })).toEqual(['how many rodents were caught, and in which traps']);
    const body = await bodyOf({ traps: { checked: 2, caught: 1, caught_in: [1], not_reached: [3] } });
    expect(body.termiteStations).toEqual([{ id: 's1', status: 'activity', touched: true }, { id: 's2', status: 'ok' }, { id: 's3', status: 'inaccessible', touched: true }]);
    expect(body.structuredFindings.values).toMatchObject({ trap_visit_type: 'Follow-up check', traps_checked: '2', captures: '1' });
  });

  test('a map made today, all traps taken out, or a product goes to the phone', async () => {
    trapping(); mapped(new Date());
    expect(await preview(say({ traps: { checked: 3, caught: 0 } }))).toMatchObject({ code: 'own_questions' });
    mapped();
    expect(await preview(say({ traps: { checked: 3, caught: 0, actions: ['All traps removed (final check)'] } }))).toMatchObject({ code: 'own_questions' });
    expect(await preview(say({ products: [{ name: 'Talstar', amount: 1, unit: 'oz' }] }))).toMatchObject({ code: 'own_questions' });
  });

  test('mosquito: the gallons become this visit’s own mix, at the phone form’s rates', async () => {
    mosquito();
    const card = await preview(say({ tank_gallons: 3 }));
    expect(card.products).toMatchObject([{ name: 'Suspend Polyzone', amount: '3.3 fl oz', method: 'foliar spray in 3 gallons of mix' }, { name: 'Tekko Pro IGR', amount: '3 fl oz' }]);
    expect(card._version.body).toMatchObject({ protocolActionsCompleted: ['Directed barrier treatment'], structuredObservations: [],
      products: [{ productId: 'm1', applicationMethod: 'foliar_spray', totalAmount: 3.3, amountUnit: 'fl_oz', rate: 1.1, rateUnit: 'fl_oz/gal', sprayedGallons: 3, targets: ['Mosquitoes'] }, { productId: 'm2' }] });
    expect((await preview(say({ tank_gallons: 0 }))).missing).toContain('how many gallons were sprayed');
  });

  test.each(['none', 'callback'])('mosquito, mix %s: gallons that name no product are asked about, even beside a dunk', async (mix) => {
    mosquito({ mix });
    const dunk = { name: 'dunk', amount: 2, unit: 'each' };
    expect((await preview(say({ tank_gallons: 3, products: [dunk] }))).missing).toEqual(['which product was sprayed, and how much of it']);
    const body = await bodyOf({ tank_gallons: 3, products: [dunk, { name: 'Polyzone', amount: 3, unit: 'fl oz' }] });
    expect(body.products.map((p) => [p.productId, p.totalAmount])).toEqual([['m3', 2], ['m1', 3]]);
  });

  test('mosquito dunks are counted, and the one-time spray keeps its own form', async () => {
    mosquito();
    const dunks = { products: [{ name: 'dunk', amount: 2, unit: 'each' }] };
    expect(await bodyOf(dunks)).toMatchObject({ protocolActionsCompleted: ['Larvicide applied to labeled water source'], products: [{ applicationMethod: 'spot_treatment', totalAmount: 2, amountUnit: 'each', applicationArea: 'Standing-water source' }] });
    short.typed = true;
    expect(await bodyOf(dunks)).toMatchObject({ structuredFindings: { type: 'mosquito_event', values: { treatment_completed: 'Larvicide applied' } } });
  });

  test('off, both are refused', async () => {
    delete process.env.GATE_IB_COMPLETE_TRAP_MOSQUITO;
    ctx.eligible = false;
    mosquito();
    expect(await preview(say({ tank_gallons: 3 }))).toMatchObject({ code: 'wrong_visit_type' });
  });
});

describe('termite treatments', () => {
  const Short = require('../services/termite-treatment-fast-context');
  let termite;
  const say = (over) => ({ areas: undefined, pests: undefined, products: [{ name: 'Termidor SC' }], report: 'Treated around the home.', ...over });
  const missing = async (over) => (await preview(say(over))).missing;
  const bodyOf = async (over) => (await preview(say(over)))._version.body;
  const RUN = { feet: 120, depth_ft: 1, notice_posted: true };

  beforeEach(() => {
    process.env.GATE_IB_COMPLETE_TERMITE = 'true';
    jest.spyOn(require('../services/away-watch'), 'visitInAwayWatchWindow').mockResolvedValue(false);
    row.service_type = 'Termite Trenching Service';
    profile = { ...profile, category: 'termite', serviceKey: 'termite_trenching' };
    termite = { ok: true, eligible: true, reason: null, bookedWork: 'trench', tracedFeet: null, quotedFeet: 118, homeFeet: 200, quotedDepthFt: 1,
      service: { ...ctx.service, serviceKey: 'termite_trenching', serviceType: row.service_type, isRecurring: false },
      products: [
        { id: 't1', name: 'Termidor SC', formulation: 'SC', epa_reg_number: '7969-210', active_ingredient: 'Fipronil 9.1%' },
        { id: 't2', name: 'Termidor Foam', formulation: 'foam', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%' },
        { id: 't3', name: 'Mystery Termiticide', formulation: 'SC', epa_reg_number: '1-2' }],
    };
    jest.spyOn(Short, 'buildTermiteTreatmentFastContext').mockImplementation(async () => termite);
  });
  afterEach(() => { delete process.env.GATE_IB_COMPLETE_TERMITE; });

  test('a trench job asks for the feet, the depth and the notice, and names what is on file', async () => {
    expect(await missing()).toEqual(['how many feet were treated (118 on file)', 'how many feet deep (1 quoted)', 'whether the treatment notice is posted']);
    expect(await missing({ termite: { ...RUN, notice_posted: false } })).toEqual(['to post the notice first, then say it is posted']);
    expect(await missing({ products: undefined, termite: RUN })).toEqual(['which products were used, and how much of each']);
  });

  test('the gallons come from the feet and depth, and the glasses read them back', async () => {
    const card = await preview(say({ termite: RUN }));
    expect(card.products).toMatchObject([{ name: 'Termidor SC', amount: '38.4 fl oz', method: 'soil drench in 48 gallons of 0.06% mix', over_limit: false }]);
    expect(card._version.body.products).toEqual([expect.objectContaining({ productId: 't1', applicationMethod: 'soil_drench', totalAmount: 38.4, amountUnit: 'fl_oz', rate: 0.8, rateUnit: 'fl_oz/gal', areaValue: 120, areaUnit: 'linear_ft' })]);
    expect(plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) }).aloud)
      .toMatch(/38\.4 fluid ounces of Termidor SC, soil drench in 48 gallons of 0\.06% mix\. Trenching, 120 feet, 1 foot deep\. Notice posted\./);
  });

  test('gallons he says win, a stronger mix is his to say, and ounces of concentrate are never taken for gallons', async () => {
    const said = (amount, unit, more) => ({ products: [{ name: 'Termidor SC', amount, unit }], termite: { ...RUN, ...more } });
    expect((await bodyOf(said(40, 'gal'))).products[0].totalAmount).toBe(32);
    expect((await bodyOf(said(40, 'gal', { strength: '0.125%' }))).products[0]).toMatchObject({ rate: 1.6, totalAmount: 64 });
    expect((await bodyOf({ tank_gallons: 40, termite: RUN })).products[0].totalAmount).toBe(32);
    expect(await missing(said(32, 'oz'))).toEqual(['how many gallons of Termidor SC mix']);
  });

  test('with two products the gallons are asked for, never split', async () => {
    const both = [{ name: 'Termidor SC' }, { name: 'Termidor Foam', amount: 20, unit: 'oz' }];
    expect(await missing({ products: both, termite: RUN })).toEqual(['how many gallons of Termidor SC mix']);
    both[0] = { name: 'Termidor SC', amount: 48, unit: 'gal' };
    expect((await bodyOf({ products: both, termite: RUN })).products.map((p) => p.applicationMethod)).toEqual(['soil_drench', 'foam']);
  });

  test('foam and drilled work ask no feet; a mix there needs its gallons', async () => {
    termite.bookedWork = 'foam';
    const foam = [{ name: 'Termidor Foam', amount: 20, unit: 'oz' }];
    expect(await missing({ products: foam })).toEqual(['whether the treatment notice is posted']);
    const { structuredFindings, products } = await bodyOf({ products: foam, termite: { notice_posted: false, areas: ['Wall void'], kind: 'Drywood termites' } });
    expect(structuredFindings.values).toMatchObject({ treatment_method: 'Foam / void injection', posted_notice: 'No', target_termite: 'Drywood termites', areas_treated: 'Wall void' });
    expect(structuredFindings.values).not.toHaveProperty('linear_feet_or_stations');
    expect(products[0]).toMatchObject({ applicationArea: 'Wall void', targets: ['Drywood termites'] });
    expect(await missing({ termite: { work: 'drill', notice_posted: true } })).toEqual(['how many gallons of Termidor SC mix']);
  });

  test('a product with no strength on file goes to the phone, and off, the visit is refused', async () => {
    expect(await preview(say({ products: [{ name: 'Mystery Termiticide', amount: 2, unit: 'oz' }], termite: RUN }))).toMatchObject({ code: 'own_questions' });
    delete process.env.GATE_IB_COMPLETE_TERMITE;
    ctx.eligible = false;
    expect(await preview(say({ termite: RUN }))).toMatchObject({ code: 'wrong_visit_type' });
  });

  test('every value it can record is one the typed form accepts', async () => {
    const { validateTypedFindings } = require('../services/service-report/activity-indicators');
    const { termite: fields } = require('../services/intelligence-bar/complete-visit-tools').COMPLETE_VISIT_TOOLS[0].input_schema.properties;
    const of = (key) => fields.properties[key].items.enum;
    for (const work of fields.properties.work.enum) {
      for (const kind of fields.properties.kind.enum) {
        const { structuredFindings } = await bodyOf({ products: [{ name: 'Termidor SC', amount: 10, unit: 'gal' }], termite: { ...RUN, work, kind, evidence: of('evidence'), areas: of('areas') } });
        expect(validateTypedFindings({ ...structuredFindings, enforceRequired: true })).toMatchObject({ ok: true, missing: [] });
      }
    }
  });
});

describe('regular lawn visits (owner "Yes" 2026-12-28 to the short readback)', () => {
  const Lawn = require('../services/lawn-fast-complete');
  const Front = require('../services/lawn-front-photo');
  const Areas = require('../services/property-service-areas');
  const FERT = '00000000-0000-4000-8000-0000000000a1'; const WEED = '00000000-0000-4000-8000-0000000000a2'; const HELD = '00000000-0000-4000-8000-0000000000a3';
  const planned = (over) => ({ productId: FERT, name: 'Lawn Food 24-0-11', amount: 20, amountUnit: 'lb', applicationMethod: 'granular_broadcast', ratePer1000: 4, rateUnit: 'lb', treatedSqft: 5000, ...over });
  const LAWN_GATES = ['GATE_IB_COMPLETE_LAWN', 'GATE_LAWN_FAST_COMPLETE', 'GATE_LAWN_VISIT_ASSESSMENT'];
  const said = (over = {}) => ({ products: undefined, areas: undefined, report: undefined, lawn: { as_planned: true }, ...over });
  let lawn; let photo; let confirmPhoto;
  const aloudOf = (card, params) => plainCard({ toolName: 'complete_visit', params, preview: card, contract: contract(card) }).aloud;

  beforeEach(() => {
    for (const gate of LAWN_GATES) process.env[gate] = 'true';
    row.service_type = 'Monthly Lawn Care Service';
    profile = { ...profile, category: 'lawn_care', serviceKey: 'lawn_care_monthly' };
    photo = { id: 'as1', seen: ['weed pressure'] };
    lawn = { ok: true, eligible: true, visitType: 'recurring', readFailures: [], plannedProductsUnavailable: null, spotRules: true,
      service: { ...ctx.service, serviceKey: 'lawn_care_monthly', serviceType: row.service_type, technicianId: 't1' },
      assessment: { exists: true, id: 'as1', confirmed: false, unusableReason: null },
      plannedProducts: { source: 'plan', addOns: [], items: [planned(), planned({ productId: WEED, name: 'Weed Stop', amount: 10, amountUnit: 'fl oz', applicationMethod: 'broadcast_spray', ratePer1000: 2, rateUnit: 'fl oz' })] } };
    jest.spyOn(require('../services/away-watch'), 'visitInAwayWatchWindow').mockResolvedValue(false);
    jest.spyOn(Lawn, 'buildLawnFastContext').mockImplementation(async () => lawn);
    jest.spyOn(PestRecap, 'loadRecapCatalogProducts').mockResolvedValue([
      { id: FERT, name: 'Lawn Food 24-0-11', formulation: 'granular' }, { id: WEED, name: 'Weed Stop', formulation: 'SC' }, { id: HELD, name: 'Fungus Hold', formulation: 'SC' }]);
    jest.spyOn(Areas, 'propertyServiceAreasEnabled').mockReturnValue(true);
    jest.spyOn(Areas, 'readAreaMeasurements').mockResolvedValue({ propertyId: 'prop1', version: 'v1', areas: { lawn: { sqft: 5200 } } });
    jest.spyOn(Front, 'photoOf').mockImplementation(async () => photo);
    confirmPhoto = jest.spyOn(Front, 'confirmPhoto').mockResolvedValue();
  });
  afterEach(() => { for (const gate of LAWN_GATES) delete process.env[gate]; });

  test.each(LAWN_GATES)('with %s off, the visit goes to its own sheet', async (gate) => {
    process.env[gate] = 'false';
    expect(await preview(said())).toMatchObject({ code: 'wrong_visit_type' });
  });

  test('"as planned" records the plan and reads back only the photo and the bill', async () => {
    const card = await preview(said());
    expect(aloudOf(card, said())).toBe('Finish Monthly Lawn Care Service for Pat Tester, as planned. The front yard photo shows weed pressure. '
      + `${/The bill is .*$/.exec(aloudOf(card, said()))[0]}`);
    expect(aloudOf(card, said())).toMatch(/The bill is \$107\.00.*Press twice to finish and send\.$/);
    const text = cardText(card);
    expect(text).toMatch(/Lawn Food 24-0-11: 20 lb, .*5,000 square feet/);
    expect(text).toMatch(/We treated your lawn today with Lawn Food 24-0-11 and Weed Stop\./);
    expect(confirmPhoto).not.toHaveBeenCalled();
    expect(await confirm(card, OFFICE, said())).toMatchObject({ success: true });
    expect(confirmPhoto).toHaveBeenCalledWith('as1', 'staff-1');
    expect(confirmPhoto.mock.invocationCallOrder[0]).toBeLessThan(complete.mock.invocationCallOrder[0]);
    expect(complete.mock.calls[0][0].body).toMatchObject({
      lawnFast: { visitType: 'recurring' }, lawnAssessmentId: 'as1', includePayLink: true, requestReview: true,
      expectedVisit: { technicianId: 't1', serviceKey: 'lawn_care_monthly' },
      propertyServiceArea: { propertyId: 'prop1', version: 'v1', kind: 'lawn', treatedSqft: 5200 },
      products: [
        { productId: FERT, totalAmount: 20, amountUnit: 'lb', rate: 4, rateUnit: 'lb', areaValue: 5000, areaUnit: 'sqft' },
        { productId: WEED, totalAmount: 10, amountUnit: 'fl_oz', rate: 2, rateUnit: 'fl_oz', areaValue: 5000 },
      ],
    });
    expect(complete.mock.calls[0][0].body).not.toHaveProperty('lawnProtocolCompletion');
  });

  test('what differed is read out in full, and a planned product not used is recorded as skipped', async () => {
    const params = said({ products: [{ name: 'lawn food', amount: 15, unit: 'lb' }], lawn: { as_planned: true, not_used: ['weed stop'] } });
    const card = await preview(params);
    expect(aloudOf(card, params)).toMatch(/^Finish Monthly Lawn Care Service for Pat Tester\. 15 pounds of Lawn Food 24-0-11, .*Planned but not used: Weed Stop\. The front yard photo shows weed pressure\./);
    expect(card._version.body).toMatchObject({ lawnProtocolCompletion: { skippedProducts: [{ productId: WEED, productName: 'Weed Stop' }] }, products: [{ totalAmount: 15, applicationMethod: 'granular_broadcast' }] });
    expect(card._version.body.products[0]).not.toHaveProperty('rate');
  });

  test('without "as planned" only what he named counts, and the rest is told as not used', async () => {
    const card = await preview(said({ lawn: undefined, products: [{ name: 'weed stop', amount: 8, unit: 'oz' }] }));
    expect(card).toMatchObject({ products: [{ name: 'Weed Stop', amount: '8 fl oz' }], counted: ['Planned but not used: Lawn Food 24-0-11', 'The front yard photo shows weed pressure'] });
  });

  test('a spot spray has no planned amount: he says it', async () => {
    lawn.plannedProducts.items[1].applicationMethod = 'spot_treatment';
    expect((await preview(said())).missing).toEqual(['how much Weed Stop']);
  });

  test('the model can not pass a planned row of its own', async () => {
    const card = await preview(said({ lawn: undefined, products: [{ name: 'weed stop', planned: { productId: FERT, amount: 999, amountUnit: 'lb', applicationMethod: 'granular_broadcast' } }] }));
    expect(card.missing).toEqual(['how much Weed Stop', expect.stringMatching(/^the unit for Weed Stop/)]);
  });

  test('no photo, or one still being read, is asked for before any card', async () => {
    photo = { asks: 'for a photo of the front yard, then to say it again a minute later' };
    expect(await preview(said())).toMatchObject({ code: 'missing_details', missing: [photo.asks] });
  });

  test('a finding that changed after the card needs a fresh card', async () => {
    const card = await preview(said());
    photo = { id: 'as1', seen: ['weed pressure', 'chinch bug damage'] };
    expect(await confirm(card, OFFICE, said())).toMatchObject({ code: 'preview_changed' });
    expect(confirmPhoto).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  test.each([
    ['new sod', () => { lawn.newSod = { date: 'x' }; }],
    ['the May insect check', () => { lawn.plannedProducts.tetrinoScout = { asked: true }; }],
    ['a one-time lawn visit', () => { lawn.visitType = 'one_time'; }],
    ['a photo of another property', () => { lawn.assessment.unusableReason = 'property_scope'; }],
    ['a failed read', () => { lawn.readFailures = ['planned_products']; }],
  ])('%s goes to its own sheet', async (_name, change) => {
    change();
    expect(await preview(said())).toMatchObject({ error: expect.any(String), code: expect.not.stringMatching(/missing_details/) });
  });

  test('a product the sheet holds today is refused by name', async () => {
    lawn.plannedProducts.takeAllProductIds = [HELD];
    expect(await preview(said({ products: [{ name: 'fungus hold', amount: 3, unit: 'oz', method: 'spot_treatment' }] }))).toMatchObject({ code: 'own_questions', error: expect.stringMatching(/Fungus Hold/) });
  });

  test('last visit\'s list is never "the plan"', async () => {
    lawn.plannedProducts.source = null;
    expect((await preview(said())).missing).toEqual(['which products were used, and how much of each']);
  });
});

describe('a visit that did not go as normal (GATE_IB_COMPLETE_OUTCOMES)', () => {
  const { cardAloud } = require('../services/intelligence-bar/complete-visit-tools');
  const none = { products: undefined, areas: undefined, report: undefined };
  const closing = (over) => ({ ...none, ...over });
  const FREE = { found: true, prediction: 'confident', will_invoice: false, reason_code: 'no_mint_trigger', reason: 'nothing bills' };
  const INCOMPLETE = closing({ outcome: 'incomplete', outcome_note: 'The back gate was locked' });
  const DECLINED = closing({ outcome: 'customer_declined' });
  const LOOKED = closing({ outcome: 'inspection_only', report: 'Looked around the home and found no ants.' });
  beforeEach(() => { process.env.GATE_IB_COMPLETE_OUTCOMES = 'true'; bill = FREE; });
  afterAll(() => { delete process.env.GATE_IB_COMPLETE_OUTCOMES; });

  test('switched off, any outcome but a normal one goes to the sheet, never through as completed', async () => {
    process.env.GATE_IB_COMPLETE_OUTCOMES = 'false';
    for (const said of [INCOMPLETE, DECLINED, LOOKED, { outcome: 'follow_up_needed', outcome_note: 'Bait again' }]) {
      expect(await preview(said)).toMatchObject({ code: 'outcome_on_sheet' });
    }
    expect(await preview({ outcome: 'completed' })).toMatchObject({ preview: true });
  });

  test('not finished: asks why, then says nothing is sent or billed, and sends exactly that', async () => {
    expect(await preview(closing({ outcome: 'incomplete' }))).toMatchObject({ code: 'missing_details', missing: ['why it was not finished'] });
    bill = INVOICE;
    const card = await preview(INCOMPLETE);
    expect(cardAloud(card)).toBe('Close Quarterly Pest Control for Pat Tester as not finished. The office gets an alert: “The back gate was locked”. It does not come back on the schedule by itself. Nothing is sent to the customer. No bill. Press twice to close it.');
    expect(contract(card).notifies_customer).toBe(false);
    expect(cardText(card)).not.toMatch(/Texts the customer|review|invoice for/);
    const plain = plainCard({ toolName: 'complete_visit', params: INPUT, preview: card, contract: contract(card) });
    expect(plain).toMatchObject({ title: "Close Pat Tester's quarterly pest control visit as not finished?", button: 'Close visit' });
    expect(JSON.stringify(plain)).not.toMatch(/gets a message|reads this report/);
    complete.mockResolvedValue({ status: 200, body: { success: true, invoiceId: null } });
    const done = await confirm(card, OFFICE, INCOMPLETE);
    expect(done.note).toBe('The visit is closed as not finished. Nothing was sent to the customer. No invoice was made.');
    expect(done.aloud).toBeUndefined();
    expect(complete.mock.calls[0][0].body).toMatchObject({ visitOutcome: 'incomplete', incompleteReason: 'The back gate was locked', products: [], sendCompletionSms: false, requestReview: false, expectedVisit: { customerId: 'c1' } });
  });

  test('declined: reads out the fixed report; no review ask, no bill, his words stay in the office', async () => {
    const card = await preview({ ...DECLINED, outcome_note: 'Has guests today' });
    const said = cardAloud(card);
    expect(said).toMatch(/as customer declined\./);
    expect(said).toMatch(/The report says the service was not completed, and to reply to reschedule\./);
    expect(said).toMatch(/Texts the customer their report\. It may also be emailed\. No bill\. Press twice to finish and send\.$/);
    expect(cardText(card)).toMatch(/“Today we stopped by .* service was not completed at the property\./);
    expect(contract(card).notifies_customer).toBe(true);
    await confirm(card, OFFICE, { ...DECLINED, outcome_note: 'Has guests today' });
    const { body } = complete.mock.calls[0][0];
    expect(body).toMatchObject({ visitOutcome: 'customer_declined', products: [], officeNote: 'Has guests today', requestReview: false, reviewSuppression: 'customer_declined', includePayLink: false });
    expect(JSON.stringify([body.customerRecap, body.technicianNotes])).not.toMatch(/guests/);
  });

  test('a declined visit that bills all the same, or is paid for already, goes to the sheet; the bill is asked for as not performed', async () => {
    bill = INVOICE;
    expect(await preview(DECLINED)).toMatchObject({ code: 'bills_anyway' });
    expect(require('../services/closeout-bill-preview').previewCloseoutBill).toHaveBeenLastCalledWith(ID, { visitPerformed: false });
    for (const reason_code of ['covered_by_monthly_dues', 'covered_by_annual_prepay', 'covered_by_prepayment', 'held_for_manual_billing']) {
      bill = { ...FREE, reason_code };
      expect(await preview(DECLINED)).toMatchObject({ code: 'text_does_not_fit' });
      expect(await preview(LOOKED)).toMatchObject({ code: 'text_does_not_fit' });
      expect(await preview(INCOMPLETE)).toMatchObject({ preview: true });
    }
    for (const [state, code] of [[{ ...FREE, existing_invoice: { id: 'i1' } }, 'already_invoiced'], [{ found: true, prediction: 'uncertain', will_invoice: null }, 'bill_uncertain']]) {
      bill = state;
      for (const said of [INCOMPLETE, DECLINED, LOOKED]) expect(await preview(said)).toMatchObject({ code });
    }
  });

  test('only looked at: his words are the report, and the closeout is the one that never bills', async () => {
    expect(await preview({ ...LOOKED, report: undefined })).toMatchObject({ code: 'missing_details' });
    expect(await preview({ ...LOOKED, report: 'The home is safe and guaranteed.' })).toMatchObject({ code: 'report_wording' });
    bill = INVOICE;
    const card = await preview(LOOKED);
    expect(cardAloud(card)).toMatch(/The report says: Looked around the home and found no ants\..* No bill\. Press twice to finish and send\.$/);
    await confirm(card, OFFICE, LOOKED);
    expect(complete.mock.calls[0][0].body).toMatchObject({ visitOutcome: 'inspection_only', noTreatmentNeeded: true, customerRecap: LOOKED.report, products: [], requestReview: false });
  });

  test('a visit where something was used is never closed as if nothing was', async () => {
    for (const used of [{ products: INPUT.products }, { tank_gallons: 3 }, { traps: { set: 2 } }, { lawn: { as_planned: true } }, { termite: { feet: 10 } }]) {
      for (const said of [INCOMPLETE, DECLINED, LOOKED]) expect(await preview({ ...said, ...used })).toMatchObject({ code: 'work_was_done' });
    }
  });

  test('follow-up needed: still asks for the products, bills as usual, and says the office is told', async () => {
    bill = INVOICE;
    const said = { outcome: 'follow_up_needed', outcome_note: 'Check the garage nest' };
    expect(await preview({ ...said, products: undefined })).toMatchObject({ code: 'missing_details' });
    expect(await preview({ outcome: 'follow_up_needed' })).toMatchObject({ missing: ['what still needs a follow-up'] });
    const card = await preview(said);
    expect(cardAloud(card)).toMatch(/Marked follow-up needed\. The office gets an alert, and your note: “Check the garage nest”\..*review ask if one is due\. The bill is \$107\.00/);
    expect(cardText(card)).toMatch(/marked follow-up needed/);
    await confirm(card, OFFICE, said);
    const { body } = complete.mock.calls[0][0];
    expect(body).toMatchObject({ visitOutcome: 'follow_up_needed', officeNote: 'Check the garage nest', requestReview: true, products: [{ productId: 'p1' }] });
    expect([body.customerRecap, body.technicianNotes].join()).not.toMatch(/garage nest/);
  });

  test('customer concern: the report quotes it, so it is read back; no review is asked for; an entry code is refused', async () => {
    bill = INVOICE;
    const said = { outcome: 'customer_concern', outcome_note: 'Ants came back in the kitchen' };
    const card = await preview(said);
    expect(cardAloud(card)).toMatch(/The report shows what the customer said: “Ants came back in the kitchen”\. No review ask\./);
    expect(cardAloud(card)).not.toMatch(/if one is due/);
    expect(cardText(card)).not.toMatch(/Google review/);
    await confirm(card, OFFICE, said);
    expect(complete.mock.calls[0][0].body).toMatchObject({ visitOutcome: 'customer_concern', customerConcernText: 'Ants came back in the kitchen', requestReview: false, reviewSuppression: 'customer_concern' });
    expect(await preview({ ...said, outcome_note: 'The gate code is 4417' })).toMatchObject({ code: 'report_wording' });
  });

  test('an outcome changed after the card needs a fresh card', async () => {
    const card = await preview(INCOMPLETE);
    expect(await confirm(card, OFFICE, DECLINED)).toMatchObject({ code: 'preview_changed' });
    expect(complete).not.toHaveBeenCalled();
  });
});
