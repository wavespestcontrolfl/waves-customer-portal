/**
 * purchase-receipts/siteone-invoices.js — which emails are SiteOne invoices,
 * the invoice number the email itself names, and the reconciliation that
 * decides whether the invoice pipeline's AI-extracted lines may move stock.
 * The numbers are a real invoice's; its identifiers are synthetic.
 */
const {
  isSiteOneInvoiceEmail, isCombinedInvoiceEmail, emailInvoices, verificationProblem, readSiteOneInvoice,
} = require('../services/purchase-receipts/siteone-invoices');

const INVOICE = '900000001-001';
const extracted = () => ({
  invoice_number: INVOICE, subtotal: 198.34, tax: 13.88, total: 212.22,
  line_items: [
    { description: 'CSI-Pest Taurus SC Broad Spectrum Liquid Concentrate Termiticide/Insecticide 78 fl oz. Bottle (QGCY) UOM:EA', quantity: 1, unit_price: 95, total: 95 },
    { description: 'Control Solutions Cyper TC Contact Liquid Concentrate Insecticide/Termiticide 1 gal. Jug', quantity: 1, unit_price: 82.345, total: 82.35 },
    { description: 'Flowzone Cyclone 3 Variable Pressure 18V Battery Powered Sprayer (4-Gallon)', quantity: 1, unit_price: 269.99, total: 269.99 },
    { description: 'LESCO 18V Variable Flow Zero Pump 4 gal. Battery Powered Backpack Sprayer (Credit Reason: Does Not Want)', quantity: -1, unit_price: 249, total: -249 },
  ],
});
const storeEmail = { id: 'e-store', from_address: 'AB00000@siteone.com', subject: `SiteOne Confirmation : Invoice #${INVOICE}`, received_at: new Date('2026-09-27T12:00:00Z') };
const billingEmail = {
  id: 'e-bill', from_address: 'siteoneus@billtrust.com', subject: 'Acct No. 0000000: Your Invoice From SiteOne Landscape Supply, LLC is Attached',
  body_text: '', body_html: `<td><U>AMOUNT</U></td></tr><tr><td>&nbsp;</td><td align=center>${INVOICE}</td><td align=center></td><td>$212.22</td>`,
  received_at: new Date('2026-09-28T04:39:00Z'),
};

// Two invoices in one day: one billing email, one PDF.
const SECOND = '900000002-001';
const combinedEmail = {
  ...billingEmail, id: 'e-combined', subject: 'Acct No. 0000000: Your Invoices From SiteOne Landscape Supply, LLC are Attached',
  body_html: `<tr><td align=center>${INVOICE}</td><td align=center></td><td align=center>$212.22</td></tr>\r\n<tr><td align=center>${SECOND}</td><td align=center>PO 7</td><td align=center>$1,070.00</td></tr>`,
};
const second = () => ({
  invoice_number: SECOND, subtotal: 1000, tax: 70, total: 1070,
  line_items: [{ item_number: 'ZX900', description: 'Example Trap Each', quantity: 10, unit_price: 100, total: 1000, uom: 'EA' }],
});

describe('isSiteOneInvoiceEmail', () => {
  test.each([
    ['the store invoice email', storeEmail, true],
    ['the billing copy', billingEmail, true],
    ['the billing copy of a day with several invoices', combinedEmail, true],
    ['a store order summary (not an invoice)', { ...storeEmail, subject: 'SiteOne Confirmation : Order Summary - Master Order #M000000000' }, false],
    ['marketing from a SiteOne subdomain', { ...storeEmail, from_address: 'marketing@grow.siteone.com' }, false],
    ['another billtrust client', { ...billingEmail, subject: 'Your Invoice From Another Supplier is Attached' }, false],
  ])('%s -> %s', (_label, email, expected) => {
    expect(isSiteOneInvoiceEmail(email)).toBe(expected);
  });
});

describe('emailInvoices', () => {
  test('the store email names it in the subject; the billing email in its HTML body, beside its amount', () => {
    expect(emailInvoices(storeEmail)).toEqual([{ number: INVOICE, amount: null }]);
    expect(emailInvoices(billingEmail)).toEqual([{ number: INVOICE, amount: 212.22 }]);
    expect(emailInvoices({ subject: 'Invoice', body_html: 'no number here' })).toEqual([]);
  });

  test('a combined email names every invoice once, each with its own row\'s amount', () => {
    const both = [{ number: INVOICE, amount: 212.22 }, { number: SECOND, amount: 1070 }];
    expect(emailInvoices(combinedEmail)).toEqual(both);
    expect(emailInvoices({ ...combinedEmail, body_text: `${INVOICE}\n${SECOND}` })).toEqual(both);
    expect(emailInvoices({ ...combinedEmail, body_html: combinedEmail.body_html.replace('$212.22', '') })[0]).toEqual({ number: INVOICE, amount: null });
    expect([storeEmail, billingEmail, combinedEmail].map(isCombinedInvoiceEmail)).toEqual([false, false, true]);
  });

  test('the subject alone makes it combined, so a body cut short is never read as one invoice', () => {
    const cut = { ...combinedEmail, body_html: combinedEmail.body_html.split('\r\n')[0] };
    expect([cut, { ...combinedEmail, body_html: null }].map(isCombinedInvoiceEmail)).toEqual([true, true]);
  });

  test('an amount is read only from the invoice\'s own row, never from a footer or a row holding two', () => {
    const body = (last) => ({ ...billingEmail, body_html: `<table><tr><td>${INVOICE}</td>${last}</tr><tr><td>Total due</td><td>$999.00</td></tr></table><p>$999.00</p>` });
    expect(emailInvoices(body('<td>$5.00</td>'))).toEqual([{ number: INVOICE, amount: 5 }]);
    expect(emailInvoices(body('<td></td>'))).toEqual([{ number: INVOICE, amount: null }]);
    expect(emailInvoices(body('<td>$5.00</td><td>$6.00</td>'))).toEqual([{ number: INVOICE, amount: null }]);
  });

  test.each(['$-5.00', '-$5.00', '($5.00)'])('a credit row printed as %s is negative', (printed) => {
    expect(emailInvoices({ ...billingEmail, body_html: `<td>${INVOICE}</td><td>${printed}</td>` })).toEqual([{ number: INVOICE, amount: -5 }]);
  });
});

describe('verificationProblem', () => {
  test('a real invoice reconciles (unit prices carry a third decimal: 82.345 -> 82.35)', () => {
    expect(verificationProblem(extracted(), INVOICE)).toBeNull();
  });

  test('an absent tax is 0, and numeric text counts as a number', () => {
    const data = { ...extracted(), tax: undefined, total: '198.34' };
    expect(verificationProblem(data, INVOICE)).toBeNull();
  });

  test.each([
    ['a different invoice number than the email names', (d) => { d.invoice_number = '900000002-001'; }, 'invoice_number'],
    ['a quantity that disagrees with its line total (ordered 2, charged for 1)', (d) => { d.line_items[0].quantity = 2; }, 'line_math'],
    ['lines that don\'t sum to the subtotal', (d) => { d.subtotal = 298.34; }, 'subtotal'],
    ['a subtotal plus tax that isn\'t the total', (d) => { d.total = 222.22; }, 'total'],
    ['an unreadable quantity', (d) => { d.line_items[1].quantity = 'one'; }, 'missing_amounts'],
    ['every amount missing (null would read as 0 and reconcile)', (d) => {
      d.line_items = [{ description: 'Taurus SC 78 fl oz. UOM:EA', quantity: 2, unit_price: null, total: null }];
      Object.assign(d, { subtotal: null, tax: null, total: null });
    }, 'missing_amounts'],
    ['a blank subtotal', (d) => { d.subtotal = ''; }, 'missing_amounts'],
    ['a tax that isn\'t a number', (d) => { d.tax = 'n/a'; }, 'missing_amounts'],
  ])('%s -> %s', (_label, mutate, problem) => {
    const data = extracted();
    mutate(data);
    expect(verificationProblem(data, INVOICE)).toBe(problem);
  });
});

describe('readSiteOneInvoice', () => {
  // email_attachments lookup: .where().whereNotNull().first() -> the stored extraction.
  const conn = (extractedData) => () => {
    const q = { where: () => q, whereNotNull: () => q, first: async () => (extractedData === undefined ? undefined : { extracted_data: extractedData }) };
    return q;
  };
  const now = new Date('2026-09-27T13:00:00Z').getTime(); // an hour after the store email

  test('not read into lines yet: pending inside the 2-hour grace, then one unreadable placeholder', async () => {
    expect(await readSiteOneInvoice(storeEmail, now, conn(undefined))).toEqual({ pending: true });
    expect(await readSiteOneInvoice(storeEmail, now + 2 * 3600e3, conn(undefined))).toEqual({ number: INVOICE, problem: 'unreadable', lines: [] });
  });

  test('a read invoice yields its lines in invoice order (both copies key a line the same way)', async () => {
    const invoice = await readSiteOneInvoice(storeEmail, now, conn(JSON.stringify(extracted())));
    expect(invoice.problem).toBeNull();
    expect(invoice.lines.map(({ quantity, lineNo }) => [quantity, lineNo])).toEqual([[1, 1], [1, 2], [1, 3], [-1, 4]]);
  });

  test.each([
    ['a printed PO, trimmed', ' WAVES-AB12CD34 ', 'WAVES-AB12CD34'],
    ['no PO printed (null)', null, null],
    ['a blank PO', '   ', null],
    ['a PO that is not text', 12345, null],
  ])('the invoice\'s purchase order: %s', async (_label, printed, expected) => {
    const invoice = await readSiteOneInvoice(storeEmail, now, conn({ ...extracted(), purchase_order: printed }));
    expect(invoice.purchaseOrder).toBe(expected);
  });

  test('an extraction from before the field existed has no PO', async () => {
    expect((await readSiteOneInvoice(storeEmail, now, conn(extracted()))).purchaseOrder).toBeNull();
  });

  test.each([
    ['the day of the email', '2026-09-27', '2026-09-27'],
    ['a week before the email', '2026-09-20', '2026-09-20'],
    ['more than a week before it: a misread', '2026-02-07', null],
    ['after the email', '2026-09-28', null],
    ['a day that does not exist', '2026-09-31', null],
    ['not in year-month-day form', '9/27/2026', null],
    ['no day printed', undefined, null],
  ])('the day printed on the invoice: %s', async (_label, printed, expected) => {
    expect((await readSiteOneInvoice(storeEmail, now, conn({ ...extracted(), invoice_date: printed }))).purchasedOn).toBe(expected);
  });

  test('the billing copy that lands after midnight in UTC, but not yet in Florida, is dated by the Florida day', async () => {
    // 11:39 PM on September 27 in Florida is already September 28 in UTC.
    const lateCopy = { ...billingEmail, received_at: new Date('2026-09-28T03:39:00Z') };
    const day = async (printed) => (await readSiteOneInvoice(lateCopy, now, conn({ ...extracted(), invoice_date: printed }))).purchasedOn;
    expect([await day('2026-09-27'), await day('2026-09-28')]).toEqual(['2026-09-27', null]);
  });

  test('each line\'s unit of measure: the extracted field, else a "UOM:EA" in its description, else null', async () => {
    const data = extracted();
    data.line_items[1].uom = 'cs';
    const invoice = await readSiteOneInvoice(storeEmail, now, conn(data));
    expect(invoice.lines.map(({ uom }) => uom)).toEqual(['EA', 'CS', null, null]);
  });

  test.each([
    ['empty', []],
    ['not a list', { description: 'Taurus SC' }],
    ['missing a quantity', [{ description: 'Taurus SC 78 fl oz. UOM:EA', quantity: null, unit_price: 95, total: 95 }]],
    ['a blank quantity', [{ description: 'Taurus SC 78 fl oz. UOM:EA', quantity: '', unit_price: 95, total: 95 }]],
  ])('read, but its lines are %s: one unreadable placeholder, never a crash or a silent 0', async (_label, lineItems) => {
    expect(await readSiteOneInvoice(storeEmail, now, conn({ ...extracted(), line_items: lineItems })))
      .toEqual({ number: INVOICE, problem: 'unreadable', lines: [] });
  });

  describe('a combined email', () => {
    const read = (stored, number) => readSiteOneInvoice(combinedEmail, combinedEmail.received_at.getTime(), conn(stored), number);
    const both = () => ({ invoices: [extracted(), second()] });

    test('each invoice is read on its own, whatever order the PDF holds them in', async () => {
      const stored = { invoices: [second(), extracted()] };
      const [one, two] = [await read(stored, INVOICE), await read(stored, SECOND)];
      expect([one.number, one.problem, one.lines.length]).toEqual([INVOICE, null, 4]);
      expect([two.number, two.problem]).toEqual([SECOND, null]);
      expect(two.lines).toEqual([{ title: 'Example Trap Each', quantity: 10, lineNo: 1, uom: 'EA', itemNumber: 'ZX900', unitPrice: 100, amount: 1000 }]);
      expect(await read(stored, '900000003-001')).toBeNull();
    });

    test.each([
      ['one invoice missing', (d) => { d.invoices.pop(); }],
      ['one invoice twice, the other missing', (d) => { d.invoices[1].invoice_number = INVOICE; }],
      ['an invoice the email does not list', (d) => { d.invoices.push({ ...second(), invoice_number: '900000003-001' }); }],
      ['a number misread', (d) => { d.invoices[1].invoice_number = '900000020-001'; }],
      ['one merged invoice, not a list', (d) => { delete d.invoices; Object.assign(d, extracted()); }],
      ['an empty list', (d) => { d.invoices = []; }],
    ])('a PDF that cannot be told apart (%s) is unreadable for every invoice in it', async (_label, mutate) => {
      const stored = both();
      mutate(stored);
      for (const number of [INVOICE, SECOND]) {
        expect(await read(stored, number)).toEqual({ number, problem: 'unreadable', lines: [] });
      }
    });

    test('a body cut short after the first invoice is unreadable, never one invoice', async () => {
      const cut = { ...combinedEmail, body_html: combinedEmail.body_html.split('\r\n')[0] };
      for (const stored of [both(), extracted(), { invoices: [extracted()] }]) {
        expect((await readSiteOneInvoice(cut, cut.received_at.getTime(), conn(stored))).problem).toBe('unreadable');
      }
    });

    test('an invoice that adds up but is not the amount the email prints is held; the other is not', async () => {
      const stored = both();
      Object.assign(stored.invoices[1], { subtotal: 500, tax: 35, total: 535 });
      Object.assign(stored.invoices[1].line_items[0], { quantity: 5, total: 500 });
      expect((await read(stored, SECOND)).problem).toBe('email_amount');
      expect((await read(stored, INVOICE)).problem).toBeNull();
      Object.assign(stored.invoices[1], second(), { tax: 70.01, total: 1070.01 }); // one cent off is still not the emailed amount
      expect((await read(stored, SECOND)).problem).toBe('email_amount');
    });
  });

  test.each([
    ['as printed', 'M900', 'M900'],
    ['a number', 82100000, '82100000'],
    ['blank', ' ', null],
    ['a word, not an item number', 'null', null],
    ['absent', undefined, null],
  ])('each line\'s item number: %s', async (_label, printed, expected) => {
    const data = extracted();
    data.line_items[0].item_number = printed;
    expect((await readSiteOneInvoice(storeEmail, now, conn(data))).lines[0].itemNumber).toBe(expected);
  });

  test('an email that names no invoice number is not keyed at all', async () => {
    expect(await readSiteOneInvoice({ ...billingEmail, body_html: '' }, now, conn(extracted()))).toBeNull();
  });
});
