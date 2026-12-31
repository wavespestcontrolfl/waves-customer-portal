/**
 * IB create_invoice (owner ruling 2026-10-12, Stage 3 cards): the Invoices page "Create invoice" handler run in
 * process behind a card, on the platform path (needs GATE_IB_PLATFORM). What the card shows (customer
 * and city, every line, tax, total, due date, linked visit, that the draft is not sent), the refusals (no customer,
 * amounts at or below 0, no lines, too many lines, a visit that is not the customer's, a payer on a statement, a
 * retention offer), pin drift, platform off, admin only, and that the commit runs the page's handler once with the card's
 * body and total. The handlers are mocked here; admin-invoices-create-handler-replay.test.js covers the real ones.
 * Nothing here reaches a provider. Synthetic names only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../routes/admin-invoices', () => ({ createInvoiceFromBar: jest.fn(), createInvoiceFromServiceFromBar: jest.fn() }));
const mockMintChain = jest.fn();
jest.mock('../services/scheduled-invoice-mint', () => ({ acquireScheduledMintLockChain: (...a) => mockMintChain(...a), acquireScheduledInvoiceMintLock: jest.fn(async () => {}) }));
const mockPreviewTotals = jest.fn();
jest.mock('../services/invoice', () => ({ previewInvoiceTotals: (...a) => mockPreviewTotals(...a) }));
const mockResolvePayer = jest.fn();
jest.mock('../services/payer', () => ({ ...jest.requireActual('../services/payer'), resolveForInvoice: (...a) => mockResolvePayer(...a) }));
const mockEarlierBills = jest.fn();
jest.mock('../services/intelligence-bar/earlier-bills', () => ({ ...jest.requireActual('../services/intelligence-bar/earlier-bills'), findEarlierBills: (...a) => mockEarlierBills(...a) }));

const db = require('../models/db');
const Invoices = require('../routes/admin-invoices');
const tools = require('../services/intelligence-bar/create-invoice-tools');
const { executeCreateInvoiceTool, CREATE_INVOICE_TOOLS, cardLines } = tools;
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const CUST = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const REC = '00000000-0000-4000-8000-0000000000e1';
const VISIT = '00000000-0000-4000-8000-0000000000d1';
const INV = '00000000-0000-4000-8000-0000000000a1';
const ADMIN = { isAdmin: true, technicianId: 'staff-1', operationId: 'op-1' };

let state;
function freshState() {
  return {
    customers: [{ id: CUST, first_name: 'Robin', last_name: 'Sample', city: 'Sampleton', property_type: 'residential', payer_id: null, deleted_at: null }],
    service_records: [{ id: REC, customer_id: CUST, service_type: 'Quarterly Pest Control', service_date: '2099-01-05', status: 'completed', scheduled_service_id: VISIT }],
    invoices: [],
    retention_offers: [],
    scheduled_services: [{ id: VISIT, customer_id: CUST, payer_id: null }],
    payers: [{ id: 'payer-1' }],
    locks: [],
  };
}

// A small knex stand-in: plain-object where / whereNull / whereNotIn filter the seeded rows. Any write throws.
function makeDb() {
  function builder(table) {
    const q = { wheres: [], nulls: [], notIns: [], single: false };
    const rows = () => {
      const found = (state[table] || []).filter((row) => q.wheres.every((group) => group.some((w) => Object.entries(w).every(([k, v]) => String(row[k]) === String(v))))
        && q.nulls.every((k) => row[k] == null)
        && q.notIns.every(([k, list]) => !list.includes(row[k])));
      return q.single ? found[0] : found;
    };
    const b = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') return (res, rej) => Promise.resolve().then(rows).then(res, rej);
        // An object is one condition; a function is an OR-group of the conditions it adds (this.where / this.orWhere).
        if (prop === 'where') {
          return (arg) => {
            if (typeof arg === 'function') {
              const group = [];
              arg.call({ where: (o) => { group.push(o); }, orWhere: (o) => { group.push(o); } });
              q.wheres.push(group);
            } else if (arg && typeof arg === 'object') q.wheres.push([arg]);
            return b;
          };
        }
        if (prop === 'whereNull') return (k) => { q.nulls.push(k); return b; };
        if (prop === 'whereNotIn') return (k, list) => { q.notIns.push([k, list]); return b; };
        if (prop === 'first') return () => { q.single = true; return b; };
        if (prop === 'forShare') return () => { state.locks.push(table); return b; };
        if (prop === 'whereIn') return (k, list) => { q.wheres.push([{ [k]: list[0] }]); return b; };
        if (['insert', 'update', 'del', 'delete', 'upsert', 'transaction'].includes(prop)) throw new Error(`unexpected ${String(prop)} on ${table}`);
        return () => b;
      },
    });
    return b;
  }
  return (table) => builder(table);
}

function envGate(on) {
  if (on) process.env.GATE_IB_PLATFORM = 'true';
  else delete process.env.GATE_IB_PLATFORM;
}

const LINES = [
  { description: 'Extra visit', quantity: 1, unit_price: 85 },
  { description: 'Fire ant mound treatment', quantity: 2, unit_price: 20.5 },
];
// A property manager who pays on receipt, as payer.js resolveForInvoice answers.
const MANAGER = (over = {}) => ({
  payerId: 'payer-1', poNumber: null, taxExempt: false, paymentTerms: 'due_on_receipt',
  snapshot: { display_name: 'Sample Property Group', company_name: null, ap_email: 'ap@example.invalid', billing_address_line1: null }, ...over,
});
const lineInput = (over = {}) => ({ customer_id: CUST, title: 'Extra work', line_items: LINES, due_date: '2099-02-01', ...over });
const visitInput = (over = {}) => ({ customer_id: CUST, service_record_id: REC, amount: 120, ...over });
const preview = (input = lineInput(), ctx = ADMIN) => executeCreateInvoiceTool('create_invoice', input, ctx);
const confirm = (card, input = lineInput(), ctx = ADMIN) => executeCreateInvoiceTool('create_invoice',
  { ...input, confirmed: true, _verified_invoice_create_version: card._version }, ctx);

beforeEach(() => {
  jest.clearAllMocks();
  state = freshState();
  db.mockImplementation(makeDb());
  db.raw = jest.fn(async () => {});
  // The shared lock chain returns the locked visit row.
  mockMintChain.mockImplementation(async () => ({ ...state.scheduled_services[0] }));
  envGate(true);
  mockResolvePayer.mockResolvedValue({ payerId: null, taxExempt: false, snapshot: null, paymentTerms: null });
  mockEarlierBills.mockResolvedValue([]);
  // The service's own mirror of create(): the sum of the lines, no tax for a residential customer.
  mockPreviewTotals.mockImplementation(async ({ amount }) => ({ subtotal: amount, tax_rate: 0, tax_amount: 0, total: amount }));
  Invoices.createInvoiceFromBar.mockResolvedValue({ status: 201, json: { id: INV, invoice_number: 'WPC-2099-0042', status: 'draft', total: '126.00', due_date: '2099-02-01' } });
  Invoices.createInvoiceFromServiceFromBar.mockResolvedValue({ status: 201, json: { id: INV, invoice_number: 'WPC-2099-0043', status: 'draft', total: '120.00', due_date: null } });
});
afterEach(() => envGate(false));

describe('registration', () => {
  test('a two-step write, admin only, never owner-direct, with a record-scoped policy', () => {
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('create_invoice')).toBe(true);
    expect(gates.UI_GATED_WRITE_TOOL_NAMES.has('create_invoice')).toBe(true);
    expect(registry.actions.get('create_invoice')).toMatchObject({ domain: 'customers', kind: 'internal_write', role: 'admin', approval: 'ui_confirm', scope: 'record', module: 'create-invoice-tools.js' });
    expect(registry.policyErrors).not.toContain('create_invoice');
    expect(require('../services/intelligence-bar/owner-direct').OWNER_DIRECT_TOOL_NAMES.has('create_invoice')).toBe(false);
    expect(CREATE_INVOICE_TOOLS[0].input_schema.required).toEqual(['customer_id']);
    expect(CREATE_INVOICE_TOOLS[0]._sideEffects).toBe(true);
  });

  test('the discovery search finds it by the operator’s words and says it only drafts', () => {
    for (const query of ['create invoice', 'make a draft invoice', 'bill this customer']) {
      const { definitions } = registry.discover({ query }, { role: 'admin', context: 'customers', fullAccess: false });
      expect(definitions.map((d) => d.name)).toContain('create_invoice');
    }
    expect(CREATE_INVOICE_TOOLS[0].description).toMatch(/DRAFT only/);
    expect(CREATE_INVOICE_TOOLS[0].description).toMatch(/send_invoice/);
  });

  test('platform off: not discoverable; a technician never gets it', () => {
    delete process.env.GATE_IB_PLATFORM;
    expect(registry.allowed(registry.actions.get('create_invoice'), { role: 'admin', context: 'customers' })).toBe(false);
    envGate(false);
    const { definitions } = registry.discover({ query: 'create invoice' }, { role: 'admin', context: 'customers', fullAccess: false });
    expect(definitions.map((d) => d.name)).not.toContain('create_invoice');
    envGate(true);
    expect(registry.allowed(registry.actions.get('create_invoice'), { role: 'technician', context: 'tech' })).toBe(false);
  });
});

describe('platform and login', () => {
  test('platform off: every call refuses with gate_off and nothing runs', async () => {
    envGate(false);
    expect(await preview()).toMatchObject({ code: 'gate_off' });
    expect(await executeCreateInvoiceTool('create_invoice', { ...lineInput(), confirmed: true, _verified_invoice_create_version: {} }, ADMIN)).toMatchObject({ code: 'gate_off' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
    expect(Invoices.createInvoiceFromServiceFromBar).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalled();
  });

  test('a non-admin is refused, and a confirmed run needs a positive admin flag', async () => {
    expect(await preview(lineInput(), { isAdmin: false })).toMatchObject({ code: 'permission_denied' });
    const card = await preview();
    expect(await confirm(card, lineInput(), {})).toMatchObject({ code: 'permission_denied' });
    expect(await confirm(card, lineInput(), { isAdmin: false })).toMatchObject({ code: 'permission_denied' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });
});

describe('the preview (lines)', () => {
  test('shows the customer and city, every line, tax, total, due date, and that it is a draft that sends nothing', async () => {
    const card = await preview();
    expect(card).toMatchObject({
      preview: true, tool: 'create_invoice', mode: 'lines', customer_id: CUST, customer_name: 'Robin Sample', customer_city: 'Sampleton',
      title: 'Extra work', subtotal: '$126.00', tax: '$0.00', total: '$126.00', due_date: '2099-02-01', status: 'draft',
      sends_to_customer: false, charges_card: false,
    });
    expect(card.lines).toEqual(['Extra visit: 1 x $85.00 = $85.00', 'Fire ant mound treatment: 2 x $20.50 = $41.00']);
    const text = card.effects.map((e) => e.text).join('\n');
    expect(text).toMatch(/Creates a DRAFT invoice for Robin Sample \(Sampleton\): \$126\.00/);
    expect(text).toMatch(/only a draft: nothing is sent/);
    expect(text).toMatch(/use send_invoice afterwards/);
    expect(text).toMatch(/No card is charged and no payment is recorded/);
    expect(text).toMatch(/not linked to a visit/);
    expect(card._body).toEqual({
      customerId: CUST, title: 'Extra work', notes: null, dueDate: '2099-02-01',
      lineItems: [
        { description: 'Extra visit', quantity: 1, unit_price: 85, amount: 85 },
        { description: 'Fire ant mound treatment', quantity: 2, unit_price: 20.5, amount: 41 },
      ],
    });
    expect(card._expectedTotalCents).toBe(12600);
    expect(card._approved).toEqual({ expectedTotalCents: 12600, customerId: CUST, customerPin: 'Robin Sample|Sampleton', mode: 'lines', serviceRecordId: null, scheduledServiceId: null, recordPin: null, visitInvoices: [] });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
    const lines = cardLines('create_invoice', card).map((l) => l.text).join('\n');
    expect(lines).toMatch(/Create a draft invoice for Robin Sample \(Sampleton\): \$126\.00, "Extra work"/);
    expect(lines).toMatch(/Line: Extra visit: 1 x \$85\.00 = \$85\.00/);
    expect(lines).toMatch(/Subtotal \$126\.00, tax \$0\.00, total \$126\.00/);
    expect(lines).toMatch(/Due: 2099-02-01/);
    const contract = buildContract({ toolName: 'create_invoice', params: lineInput(), displayParams: {}, preview: card, summary: 'x' });
    expect(JSON.stringify(contract)).toMatch(/use send_invoice afterwards/);
    expect(JSON.stringify(contract)).not.toMatch(/Customer will be contacted/);
  });

  test('the full notes are on the card, the pinned display and the contract; they are part of the pin', async () => {
    const notes = 'Customer asked to bill the gate repair separately.\nPO 4471.';
    const card = await preview(lineInput({ notes }));
    expect(card.notes).toBe(notes);
    expect(cardLines('create_invoice', card).map((l) => l.text)).toContain(`Notes on the invoice: ${notes}`);
    const contract = buildContract({ toolName: 'create_invoice', params: lineInput({ notes }), displayParams: {}, preview: card, summary: 'x' });
    expect(JSON.stringify(contract)).toContain('Customer asked to bill the gate repair separately.');
    expect(JSON.stringify(contract)).toContain('PO 4471.');
    const none = await preview();
    expect(cardLines('create_invoice', none).map((l) => l.text).join('\n')).not.toMatch(/Notes on the invoice/);
  });

  test('uses the server-computed tax and total, not the model’s', async () => {
    state.customers[0].property_type = 'commercial';
    mockPreviewTotals.mockResolvedValue({ subtotal: 126, tax_rate: 0.07, tax_amount: 8.82, total: 134.82 });
    const card = await preview(lineInput({ tax_rate: 0.07 }));
    expect(card).toMatchObject({ subtotal: '$126.00', tax: '$8.82', total: '$134.82' });
    expect(mockPreviewTotals).toHaveBeenCalledWith(expect.objectContaining({ customerId: CUST, amount: 126, taxRate: 0.07, title: 'Extra work' }));
    expect(card._body.taxRate).toBe(0.07);
    expect(card._expectedTotalCents).toBe(13482);
  });

  test('the due date defaults to 30 days out and is carded explicitly; a bad date or rate is refused', async () => {
    const card = await preview(lineInput({ due_date: undefined }));
    expect(card.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(card._body.dueDate).toBe(card.due_date);
    expect(await preview(lineInput({ due_date: '2099-02-30' }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ service_date: 'tomorrow' }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ tax_rate: 7 }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ tax_rate: -0.01 }))).toMatchObject({ code: 'invalid_input' });
  });

  test('a linked visit is shown, must be this customer’s, and a live invoice on it is named', async () => {
    const card = await preview(lineInput({ service_record_id: REC, service_date: '2099-01-05' }));
    expect(card.linked_visit).toBe('Quarterly Pest Control 2099-01-05');
    expect(card._body.serviceRecordId).toBe(REC);
    expect(card.effects.map((e) => e.text).join('\n')).toMatch(/links the Quarterly Pest Control visit of 2099-01-05; the visit itself is not changed/);
    state.invoices.push({ id: INV, service_record_id: REC, invoice_number: 'WPC-2099-0001', status: 'sent', total: '90.00' });
    state.invoices.push({ id: OTHER, service_record_id: REC, invoice_number: 'WPC-2099-0002', status: 'void', total: '90.00' });
    const warned = await preview(lineInput({ service_record_id: REC }));
    expect(warned.effects.map((e) => e.text).join('\n')).toMatch(/WPC-2099-0001 \(sent, \$90\.00\) already bills this visit/);
    expect(warned.effects.map((e) => e.text).join('\n')).not.toMatch(/WPC-2099-0002/);
    state.service_records[0].customer_id = OTHER;
    expect(await preview(lineInput({ service_record_id: REC }))).toMatchObject({ code: 'record_unavailable' });
    expect(await preview(lineInput({ service_record_id: 'nope' }))).toMatchObject({ code: 'invalid_target' });
  });

  test('a title is required unless a visit is linked (the page names it from the visit)', async () => {
    expect(await preview(lineInput({ title: '' }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ title: '', service_record_id: REC }))).toMatchObject({ preview: true });
  });
});

describe('the preview (from a completed visit)', () => {
  test('shows the visit, the one amount and the server total; the body is the visit route’s', async () => {
    const card = await preview(visitInput({ description: 'Extra ant treatment' }));
    expect(card).toMatchObject({ preview: true, mode: 'from_visit', customer_name: 'Robin Sample', total: '$120.00', status: 'draft', linked_visit: 'Quarterly Pest Control 2099-01-05', due_date: null });
    expect(card.lines).toEqual(['Extra ant treatment: 1 x $120.00 = $120.00']);
    expect(card._body).toEqual({ serviceRecordId: REC, amount: 120, description: 'Extra ant treatment' });
    expect(card.effects.map((e) => e.text).join('\n')).toMatch(/bills the Quarterly Pest Control visit of 2099-01-05/);
    expect(mockPreviewTotals).toHaveBeenCalledWith(expect.objectContaining({ serviceRecordId: REC, amount: 120 }));
    expect(cardLines('create_invoice', card).map((l) => l.text).join('\n')).toMatch(/Due: 30 days after it is created/);
  });

  test('refuses what the visit route would ignore, a missing visit, and both modes at once', async () => {
    expect(await preview(visitInput({ title: 'x' }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(visitInput({ tax_rate: 0.07 }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview({ customer_id: CUST, amount: 50 })).toMatchObject({ code: 'invalid_input' });
    expect(await preview(visitInput({ line_items: LINES }))).toMatchObject({ code: 'invalid_input' });
    state.service_records[0].customer_id = OTHER;
    expect(await preview(visitInput())).toMatchObject({ code: 'record_unavailable' });
  });

  test('a customer with a granted retention offer stays on the Invoices page', async () => {
    state.retention_offers.push({ id: 'r1', customer_id: CUST, status: 'granted' });
    expect(await preview(visitInput())).toMatchObject({ code: 'needs_invoices_page', reason: 'retention_offer' });
  });
});

describe('the visit and the amounts the card will not take', () => {
  test('a service record that is not completed, or has no scheduled visit, stays on the Invoices page', async () => {
    for (const status of ['scheduled', 'in_progress', 'cancelled', 'incomplete']) {
      state.service_records[0].status = status;
      expect(await preview(lineInput({ service_record_id: REC }))).toMatchObject({ code: 'visit_not_completed' });
      expect(await preview(visitInput())).toMatchObject({ code: 'visit_not_completed' });
    }
    state.service_records[0].status = 'completed';
    state.service_records[0].scheduled_service_id = null;
    expect(await preview(lineInput({ service_record_id: REC }))).toMatchObject({ code: 'needs_invoices_page', reason: 'unscheduled_record' });
    expect(await preview(visitInput())).toMatchObject({ code: 'needs_invoices_page', reason: 'unscheduled_record' });
    // No visit named: nothing to guard, the lines card still works.
    expect(await preview(lineInput())).toMatchObject({ preview: true });
  });

  test('an amount over what the decimal(10,2) invoice columns hold is refused, in a line, in the sum, with tax, and for a visit', async () => {
    const big = { description: 'x', quantity: 10000, unit_price: 1000000 };
    expect(await preview(lineInput({ line_items: [big] }))).toMatchObject({ code: 'invalid_amount', error: expect.stringMatching(/Line 1: .*more than an invoice can hold/) });
    const near = { description: 'x', quantity: 99, unit_price: 1000000 };
    const rest = { description: 'y', unit_price: 999999.99 };
    expect(await preview(lineInput({ line_items: [near, rest] }))).toMatchObject({ preview: true, total: '$99999999.99' });
    expect(await preview(lineInput({ line_items: [near, rest, { description: 'z', unit_price: 0.01 }] }))).toMatchObject({ code: 'invalid_amount', error: expect.stringMatching(/invoice total/) });
    mockPreviewTotals.mockResolvedValue({ subtotal: 99999999.99, tax_rate: 0.07, tax_amount: 7000000, total: 106999999.99 });
    expect(await preview(lineInput({ line_items: [near, rest], tax_rate: 0.07 }))).toMatchObject({ code: 'invalid_amount', error: expect.stringMatching(/with tax/) });
    expect(await preview(visitInput({ amount: 100000000 }))).toMatchObject({ code: 'invalid_amount' });
  });

  test('a tax rate past the four decimals invoices.tax_rate stores is refused; four decimals pass', async () => {
    expect(await preview(lineInput({ tax_rate: 0.075555 }))).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/at most four decimals/) });
    const card = await preview(lineInput({ tax_rate: 0.0756 }));
    expect(card._body.taxRate).toBe(0.0756);
    expect(card.tax_rate).toBe(0);
  });

  test('the generated title is shown, carried in the lines body and pinned; an operator title wins', async () => {
    const card = await preview(lineInput({ title: '', service_record_id: REC }));
    expect(card.title).toBe('Quarterly Pest Control — January 2099');
    expect(card._body.title).toBe('Quarterly Pest Control — January 2099');
    expect(cardLines('create_invoice', card)[0].text).toMatch(/"Quarterly Pest Control — January 2099"/);
    const dated = await preview(lineInput({ title: '', service_record_id: REC, service_date: '2099-03-02' }));
    expect(dated.title).toBe('Quarterly Pest Control — March 2099');
    expect(dated._version).not.toEqual(card._version);
    expect((await preview(lineInput({ service_record_id: REC })))._body.title).toBe('Extra work');
    // Visit mode: create() names it; the card shows the same name, and the pin moves if the type changes.
    const visit = await preview(visitInput());
    expect(visit.title).toBe('Quarterly Pest Control — January 2099');
    expect(visit._body.title).toBeUndefined();
    state.service_records[0].service_type = 'Termite Inspection';
    expect((await preview(visitInput())).title).toBe('Termite Inspection — January 2099');
  });
});

describe('refusals', () => {
  test('no customer, a bad customer id, an unknown customer, a deleted customer', async () => {
    expect(await preview(lineInput({ customer_id: undefined }))).toMatchObject({ code: 'invalid_target' });
    expect(await preview(lineInput({ customer_id: 'nope' }))).toMatchObject({ code: 'invalid_target' });
    expect(await preview(lineInput({ customer_id: OTHER }))).toMatchObject({ code: 'customer_not_found' });
    state.customers[0].deleted_at = new Date();
    expect(await preview()).toMatchObject({ code: 'customer_not_found' });
  });

  test('amounts at or below 0, odd cents, no lines, and more than 25 lines', async () => {
    const bad = (line) => preview(lineInput({ line_items: [line] }));
    expect(await bad({ description: 'x', unit_price: 0 })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: 'x', unit_price: -5 })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: 'x', unit_price: 10.005 })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: 'x', quantity: 0, unit_price: 5 })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: 'x', quantity: -1, unit_price: 5 })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: 'x', unit_price: 'free' })).toMatchObject({ code: 'invalid_amount' });
    expect(await bad({ description: '  ', unit_price: 5 })).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ line_items: [] }))).toMatchObject({ code: 'invalid_input' });
    expect(await preview(lineInput({ line_items: undefined }))).toMatchObject({ code: 'invalid_input' });
    const many = Array.from({ length: 26 }, (_, i) => ({ description: `Line ${i}`, unit_price: 1 }));
    expect(await preview(lineInput({ line_items: many }))).toMatchObject({ code: 'too_many_lines' });
    expect(await preview(lineInput({ line_items: many.slice(0, 25) }))).toMatchObject({ preview: true, total: '$25.00' });
    expect(await preview(visitInput({ amount: 0 }))).toMatchObject({ code: 'invalid_amount' });
    expect(await preview(visitInput({ amount: -20 }))).toMatchObject({ code: 'invalid_amount' });
  });

  test('a payer on NET terms stays on the Invoices page; an unreadable payer check refuses', async () => {
    for (const paymentTerms of ['net15', 'net30', 'net60']) {
      mockResolvePayer.mockResolvedValue(MANAGER({ paymentTerms }));
      expect(await preview()).toMatchObject({ code: 'needs_invoices_page', reason: 'payer_on_statement', error: expect.stringMatching(/Sample Property Group pays .* on NET \d\d terms.*statement.*Create it from the Invoices page/) });
    }
    mockResolvePayer.mockRejectedValue(new Error('db down'));
    expect(await preview()).toMatchObject({ code: 'unverified' });
  });

  test('a totals preview that fails or is not above $0 refuses, and nothing is created', async () => {
    mockPreviewTotals.mockRejectedValue(new Error('Service record not found for customer'));
    expect(await preview()).toMatchObject({ code: 'unverified' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });
});

describe('the confirmed run', () => {
  test('runs the page’s handler once with exactly the carded body and total, and reports a draft that was not sent', async () => {
    const card = await preview();
    const result = await confirm(card);
    expect(Invoices.createInvoiceFromBar).toHaveBeenCalledTimes(1);
    expect(Invoices.createInvoiceFromBar).toHaveBeenCalledWith({ body: card._body, approved: card._approved });
    expect(Invoices.createInvoiceFromServiceFromBar).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true, status: 'draft', invoice_id: INV, invoice_number: 'WPC-2099-0042', amount: '$126.00', due_date: '2099-02-01',
      customer_id: CUST, customer_name: 'Robin Sample', sent_to_customer: false,
    });
    expect(result.note).toMatch(/Nothing was sent and no card was charged\. To send it, use send_invoice/);
  });

  test('a visit invoice runs the visit route with the visit body', async () => {
    const card = await preview(visitInput());
    const result = await confirm(card, visitInput());
    expect(Invoices.createInvoiceFromServiceFromBar).toHaveBeenCalledWith({ body: { serviceRecordId: REC, amount: 120 }, approved: card._approved });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, invoice_number: 'WPC-2099-0043', amount: '$120.00' });
  });

  test('a confirm without the card’s pin never creates', async () => {
    expect(await executeCreateInvoiceTool('create_invoice', { ...lineInput(), confirmed: true }, ADMIN)).toMatchObject({ code: 'approval_required' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });

  test('drift in a line, the notes, the due date, the customer, the tax or the server total refuses as preview_changed', async () => {
    const card = await preview();
    const drifts = [
      [lineInput({ line_items: [{ ...LINES[0], unit_price: 86 }, LINES[1]] }), () => {}],
      [lineInput({ notes: 'extra' }), () => {}],
      [lineInput({ due_date: '2099-02-02' }), () => {}],
      [lineInput(), () => { state.customers[0].city = 'Elsewhere'; }],
      [lineInput(), () => { mockPreviewTotals.mockResolvedValue({ subtotal: 126, tax_rate: 0.07, tax_amount: 8.82, total: 134.82 }); }],
    ];
    for (const [input, change] of drifts) {
      state = freshState();
      db.mockImplementation(makeDb());
      mockPreviewTotals.mockImplementation(async ({ amount }) => ({ subtotal: amount, tax_rate: 0, tax_amount: 0, total: amount }));
      change();
      expect(await confirm(card, input)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    }
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });

  test('a refusal that appears at confirm (a payer assigned since the card) is passed on and nothing is created', async () => {
    const card = await preview();
    mockResolvePayer.mockResolvedValue(MANAGER({ paymentTerms: 'net30' }));
    expect(await confirm(card)).toMatchObject({ code: 'needs_invoices_page', preview_changed: true });
    mockResolvePayer.mockResolvedValue(MANAGER());
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });

  test('the handler’s own refusals come back as a failure, a total mismatch as preview_changed', async () => {
    const card = await preview();
    Invoices.createInvoiceFromBar.mockResolvedValueOnce({ status: 409, json: { error: 'This estimate is billed by its saved visit closeout.', code: 'VISIT_PACKET_OWNS_BILLING' } });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'create_refused', error: expect.stringMatching(/not created: This estimate is billed/) });
    Invoices.createInvoiceFromBar.mockResolvedValueOnce({ status: 409, json: { error: 'The invoice total differs from the one the card showed, so nothing was created.', code: 'IB_TOTAL_MISMATCH' } });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'preview_changed', preview_changed: true });
  });

  test('a visit-route 409 (a deposit would apply) is a known no-create; any other throw is an unknown outcome, never a retry', async () => {
    const card = await preview(visitInput());
    Invoices.createInvoiceFromServiceFromBar.mockRejectedValueOnce(Object.assign(new Error('An estimate deposit credit would apply to this invoice — bill it from Billing Recovery.'), { status: 409 }));
    expect(await confirm(card, visitInput())).toMatchObject({ failed: true, code: 'create_refused' });
    Invoices.createInvoiceFromServiceFromBar.mockRejectedValueOnce(new Error('database down'));
    const unknown = await confirm(card, visitInput());
    expect(unknown).toMatchObject({ outcome_unknown: true, code: 'execution_interrupted' });
    expect(unknown.success).toBeUndefined();
  });

  test('an answer that does not read as a draft is an unknown outcome', async () => {
    const card = await preview();
    Invoices.createInvoiceFromBar.mockResolvedValueOnce({ status: 201, json: { id: INV, status: 'sent', total: '126.00' } });
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true, code: 'create_unverified' });
  });
});

// Owner 2026-12-30: "the ask bar should be able to draft a bill to whoever pays it for a customer".
describe('a draft bill to the payer who pays on receipt', () => {
  const today = () => require('../utils/datetime-et').etDateString();
  const noDue = lineInput({ due_date: undefined });
  const text = (card) => cardLines('create_invoice', card).map((l) => l.text).join('\n');
  beforeEach(() => mockResolvePayer.mockResolvedValue(MANAGER()));

  test('the card names who the bill goes to, the total and that it stays a draft; it is due today, and is sent from the Invoices page', async () => {
    const card = await preview(noDue);
    expect(card).toMatchObject({ preview: true, billed_to: 'Sample Property Group', customer_name: 'Robin Sample', total: '$126.00', due_date: today(), sends_to_customer: false, charges_card: false });
    expect(text(card)).toMatch(/Create a draft invoice for Robin Sample \(Sampleton\), billed to Sample Property Group: \$126\.00/);
    expect(text(card)).toMatch(/The bill goes to Sample Property Group, not to Robin Sample\. They pay on receipt\. Billing email on file: ap@example\.invalid\./);
    expect(text(card)).toMatch(/only a draft: nothing is sent.*Send it from the Invoices page/);
    expect(JSON.stringify(card)).not.toMatch(/send_invoice/);
    expect((await preview()).due_date).toBe('2099-02-01');
    const contract = JSON.stringify(buildContract({ toolName: 'create_invoice', params: noDue, displayParams: {}, preview: card, summary: 'x' }));
    expect(contract).toMatch(/The bill goes to Sample Property Group, not to Robin Sample/);
  });

  test('a PO number, a missing PO, a missing billing email and a tax-exempt payer are said', async () => {
    state.payers[0].requires_po = true;
    expect(text(await preview())).toMatch(/Sample Property Group usually needs a PO number, and none is on file/);
    mockResolvePayer.mockResolvedValue(MANAGER({ poNumber: 'PO-77', taxExempt: true, snapshot: { display_name: 'Pat Sample', company_name: 'Sample Property Group', ap_email: null } }));
    const lines = text(await preview());
    expect(lines).toMatch(/PO number on the bill: PO-77\./);
    expect(lines).not.toMatch(/none is on file for this bill/);
    expect(lines).toMatch(/billed to Pat Sample \(Sample Property Group\)/);
    expect(lines).toMatch(/They have no billing email on file/);
    expect(lines).toMatch(/is tax exempt, so no tax is added/);
  });

  test('a bill that may already cover the job is named on the card, and one that appears later refuses the confirm', async () => {
    const bill = { id: 'bill-9', number: 'WPC-2099-0009', state: 'unpaid', cents: 12600, date: '2099-01-02', tie: 'is on a customer record that matches the payer and is linked to no visit' };
    const clear = await preview();
    mockEarlierBills.mockResolvedValue([bill]);
    const warned = await preview();
    expect(text(warned)).toMatch(/Check it is not billed twice: WPC-2099-0009 \(\$126\.00, unpaid, made 2099-01-02\) is on a customer record that matches the payer and is linked to no visit\./);
    expect(mockEarlierBills).toHaveBeenLastCalledWith(db, { customer: expect.objectContaining({ id: CUST }), payerId: 'payer-1', scheduledServiceId: null, exceptInvoiceIds: [] });
    expect(await confirm(clear)).toMatchObject({ code: 'preview_changed' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
    // The same read runs again inside the create transaction, on its connection.
    await expect(tools.recheckApprovedScope(db, clear._approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/earlier bills for this job changed/) });
    await expect(tools.recheckApprovedScope(db, warned._approved)).resolves.toBeUndefined();
    mockEarlierBills.mockResolvedValue([{ ...bill, tie: 'is on a customer record that matches the payer and seems to name this address' }]);
    await expect(tools.recheckApprovedScope(db, warned._approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    mockEarlierBills.mockResolvedValue([{ ...bill, state: 'paid' }]);
    await expect(tools.recheckApprovedScope(db, warned._approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    mockEarlierBills.mockResolvedValue([bill]);
    state.payers[0].requires_po = true;
    await expect(tools.recheckApprovedScope(db, warned._approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    state.payers[0].requires_po = false;
    expect(await confirm(warned)).toMatchObject({ success: true, billed_to: 'Sample Property Group' });
    mockEarlierBills.mockRejectedValue(new Error('db down'));
    expect((await preview()).preview).toBeUndefined();
  });

  const CHANGES = {
    'another payer': { payerId: 'payer-2' },
    'another name': { snapshot: { display_name: 'Other Property Group' } },
    'another billing email': { snapshot: { display_name: 'Sample Property Group', ap_email: 'new@example.invalid' } },
    'NET terms': { paymentTerms: 'net30' },
    'a tax exemption': { taxExempt: true },
    'a PO number': { poNumber: 'PO-1' },
    'nobody (the customer pays again)': { payerId: null },
  };
  test.each(Object.entries(CHANGES))('the confirm and the locked re-check both refuse when the payer became %s', async (_what, change) => {
    const card = await preview();
    mockResolvePayer.mockResolvedValue(MANAGER(change));
    expect(await confirm(card)).toMatchObject({ preview_changed: true });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
    await expect(tools.recheckApprovedScope(db, card._approved)).rejects.toMatchObject({ statusCode: 409, code: 'IB_SCOPE_CHANGED' });
  });

  test('confirmed: the page’s handler runs once with the approved payer and due date, and the answer says who it is billed to', async () => {
    const card = await preview(visitInput());
    await expect(tools.recheckApprovedScope(db, card._approved)).resolves.toBeUndefined();
    const result = await confirm(card, visitInput());
    expect(Invoices.createInvoiceFromServiceFromBar).toHaveBeenCalledWith({ body: { serviceRecordId: REC, amount: 120 }, approved: expect.objectContaining({ payerId: 'payer-1', payerDueDate: today() }) });
    expect(result).toMatchObject({ success: true, status: 'draft', billed_to: 'Sample Property Group', sent_to_customer: false });
    expect(result.note).toMatch(/billed to Sample Property Group\. Nothing was sent and no card was charged\. Send it from the Invoices page\./);
  });

  test('the created row must be billed to exactly who the card named, on no statement', () => {
    const { assertCreatedBillTo } = tools;
    const refused = expect.objectContaining({ code: 'IB_SCOPE_CHANGED', statusCode: 409 });
    const thrown = (created, approved) => { try { assertCreatedBillTo(created, approved); return null; } catch (err) { return err; } };
    expect(thrown({ payer_id: 7 }, { payerId: '7' })).toBeNull();
    expect(thrown({ payer_id: null }, {})).toBeNull();
    expect(thrown({ payer_id: null }, { payerId: 7 })).toEqual(refused);
    expect(thrown({ payer_id: 8 }, { payerId: 7 })).toEqual(refused);
    expect(thrown({ payer_id: 7 }, {})).toEqual(refused);
    expect(thrown({ payer_id: 7, payer_statement_id: 's1' }, { payerId: 7 })).toEqual(refused);
  });

  test('the bell’s Bill and send still refuses a payer’s customer: it texts the customer', async () => {
    expect(await tools.planDraftInvoice(lineInput())).toMatchObject({ code: 'needs_invoices_page', reason: 'payer_billed' });
    mockResolvePayer.mockResolvedValue({ payerId: null });
    const plan = await tools.planDraftInvoice(lineInput());
    expect(plan).toMatchObject({ preview: true });
    mockResolvePayer.mockResolvedValue(MANAGER());
    expect(await tools.commitDraftInvoice({ ...lineInput(), _verified_invoice_create_version: plan._version })).toMatchObject({ code: 'preview_changed' });
    expect(Invoices.createInvoiceFromBar).not.toHaveBeenCalled();
  });
});

describe('recheckApprovedScope (inside the create transaction)', () => {
  const approvedOf = async (input = lineInput({ service_record_id: REC })) => (await preview(input))._approved;
  const recheck = (approved) => tools.recheckApprovedScope(db, approved);

  test('passes while nothing changed, taking the visit’s mint lock first', async () => {
    const approved = await approvedOf();
    expect(approved).toMatchObject({ scheduledServiceId: VISIT, serviceRecordId: REC, visitInvoices: [] });
    await expect(recheck(approved)).resolves.toBeUndefined();
    expect(mockMintChain).toHaveBeenCalledWith(db, expect.objectContaining({ scheduledServiceId: VISIT, customerId: CUST, customerLock: 'share' }));
    const unlinked = await approvedOf(lineInput());
    mockMintChain.mockClear();
    await expect(recheck(unlinked)).resolves.toBeUndefined();
    expect(mockMintChain).not.toHaveBeenCalled();
  });

  test('the customer and the payer rows are held FOR SHARE before the payer is read, so a payer activation waits for the commit', async () => {
    const approved = await approvedOf();
    state.customers[0].payer_id = 'payer-1';
    state.locks.length = 0;
    const order = [];
    mockResolvePayer.mockImplementation(async () => { order.push(`resolve after ${state.locks.join(',')}`); return { payerId: null }; });
    await recheck(approved);
    expect(state.locks).toEqual(['customers', 'service_records', 'payers']);
    expect(order).toEqual(['resolve after customers,service_records,payers']);
    // A visit payer override is held too.
    state.scheduled_services[0].payer_id = 'payer-2';
    state.payers.push({ id: 'payer-2' });
    state.locks.length = 0;
    await recheck(approved);
    expect(state.locks).toEqual(['customers', 'service_records', 'payers']);
  });

  test('the service record is re-read FOR SHARE and its type, date, status and link must be what the card showed', async () => {
    const approved = await approvedOf();
    expect(approved.recordPin).toBe('Quarterly Pest Control|2099-01-05|completed|' + VISIT);
    await recheck(approved);
    expect(state.locks).toContain('service_records');
    state.service_records[0].service_type = 'Termite Inspection';
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/visit changed/) });
    state.service_records[0].service_type = 'Quarterly Pest Control';
    state.service_records[0].service_date = '2099-01-06';
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    state.service_records[0].service_date = '2099-01-05';
    state.service_records[0].status = 'cancelled';
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
  });

  test('the visit row is locked (shared chain) before the Bill-To read; a visit that stopped being billable or moved is a 409', async () => {
    const approved = await approvedOf();
    const order = [];
    mockMintChain.mockImplementation(async () => { order.push('chain'); return { ...state.scheduled_services[0] }; });
    mockResolvePayer.mockImplementation(async () => { order.push('payer'); return { payerId: null }; });
    await recheck(approved);
    expect(order).toEqual(['chain', 'payer']);
    mockMintChain.mockRejectedValueOnce(Object.assign(new Error('Scheduled service was cancelled'), { status: 409 }));
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/visit changed/) });
    mockMintChain.mockResolvedValueOnce({ id: VISIT, customer_id: OTHER, payer_id: null });
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    mockMintChain.mockRejectedValueOnce(new Error('db down'));
    await expect(recheck(approved)).rejects.toThrow('db down');
  });

  test('a payer assigned after the card is a 409 IB_SCOPE_CHANGED', async () => {
    const approved = await approvedOf();
    mockResolvePayer.mockResolvedValue(MANAGER());
    await expect(recheck(approved)).rejects.toMatchObject({ statusCode: 409, code: 'IB_SCOPE_CHANGED', isOperational: true, message: expect.stringMatching(/Who pays this bill.*changed after the card was shown/) });
    mockResolvePayer.mockResolvedValue(MANAGER({ paymentTerms: 'net30' }));
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/statement.*changed after the card was shown/) });
    mockResolvePayer.mockRejectedValue(new Error('db down'));
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
  });

  test('an invoice linked to the visit only through its scheduled visit counts too, on the card and at the recheck', async () => {
    state.invoices.push({ id: INV, service_record_id: null, scheduled_service_id: VISIT, invoice_number: 'WPC-2099-0008', status: 'sent', total: '70.00' });
    const card = await preview(lineInput({ service_record_id: REC }));
    expect(card.effects.map((e) => e.text).join('\n')).toMatch(/WPC-2099-0008 \(sent, \$70\.00\) already bills this visit/);
    state.invoices.length = 0;
    const approved = await approvedOf();
    state.invoices.push({ id: INV, service_record_id: null, scheduled_service_id: VISIT, invoice_number: 'WPC-2099-0008', status: 'draft', total: '70.00' });
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
  });

  test('an invoice that committed on the visit while the create waited is a 409', async () => {
    const approved = await approvedOf();
    state.invoices.push({ id: INV, service_record_id: REC, invoice_number: 'WPC-2099-0009', status: 'draft', total: '60.00' });
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/invoice on this visit changed/) });
    // A card that already named that invoice still passes while it is unchanged.
    const named = await approvedOf();
    await expect(recheck(named)).resolves.toBeUndefined();
    // Money that came in on it since the card, with its status and total unchanged, is a change too.
    state.invoices[0].amount_paid = '20.00';
    await expect(recheck(named)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    expect((await preview(lineInput({ service_record_id: REC }))).effects.map((e) => e.text).join('\n')).toMatch(/WPC-2099-0009 \(draft, \$60\.00, \$20\.00 already paid or credited\) already bills this visit/);
    state.invoices[0].amount_paid = null;
    state.invoices[0].status = 'sent';
    await expect(recheck(named)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
  });

  test('a changed or deleted customer, a moved visit link, or a granted retention offer is a 409', async () => {
    const approved = await approvedOf();
    state.customers[0].city = 'Elsewhere';
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    state.customers[0].city = 'Sampleton';
    state.service_records[0].scheduled_service_id = OTHER;
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/visit changed/) });
    state.service_records[0].scheduled_service_id = VISIT;
    state.customers[0].deleted_at = new Date();
    await expect(recheck(approved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED' });
    state.customers[0].deleted_at = null;
    const visitApproved = await approvedOf(visitInput());
    state.retention_offers.push({ id: 'r1', customer_id: CUST, status: 'granted' });
    await expect(recheck(visitApproved)).rejects.toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/retention offer/) });
  });

  test('the confirmed run reports a scope 409 from the handler as preview_changed', async () => {
    const card = await preview();
    Invoices.createInvoiceFromBar.mockResolvedValueOnce({ status: 409, json: { error: 'x', code: 'IB_SCOPE_CHANGED' } });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'preview_changed', preview_changed: true });
  });
});
