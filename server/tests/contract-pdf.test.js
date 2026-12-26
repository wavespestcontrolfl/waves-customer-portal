const { buildContractPDFBuffer } = require('../services/pdf/contract-pdf');
const { contractBodyBlocks } = require('../services/pdf/contract-body');

describe('contract-pdf', () => {
  const baseContract = {
    id: 'c1',
    title: 'Termite Retreatment Bond Agreement',
    status: 'sent',
    contract_text_snapshot: [
      'Termite Retreatment Bond Agreement',
      '',
      'Coverage — retreatment only: Waves Pest Control, LLC warrants the covered termite treatment.',
      'Bond term and renewal: Coverage runs for the bond term shown, billed with each quarterly station check.',
    ].join('\n'),
    esign_disclosure_snapshot: 'I agree to receive and sign this document electronically.',
    shared_at: '2026-06-23',
    created_at: '2026-06-23',
  };
  const customer = { first_name: 'Jane', last_name: 'Buyer', company_name: null };

  async function isPdf(buf) {
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(800);
    expect(buf.slice(0, 5).toString('latin1')).toBe('%PDF-');
  }

  const words = (text) => String(text).replace(/\*\*|^- /gm, ' ').split(/\s+/).filter(Boolean);
  const printed = (blocks) => blocks.flatMap((block) => words([
    block.lead, block.text, ...(block.lines || []).map((line) => line.text), ...(block.rows || []).flatMap(([label, value]) => [`${label}:`, value]),
  ].filter(Boolean).join(' ')));

  test('a line wrapped in ** is a bold line (F.S. 482.227 bold statements); others stay as written', () => {
    expect(contractBodyBlocks('**RETREATMENT ONLY.**\nPlain line.\n\n**Exclusions apply.**\n\na ** b ** c.')).toEqual([
      { type: 'lines', lines: [{ kind: 'title', text: 'RETREATMENT ONLY.' }, { kind: 'text', text: 'Plain line.' }] },
      { type: 'lines', lines: [{ kind: 'bold', text: 'Exclusions apply.' }] },
      { type: 'paragraph', lead: '', text: 'a ** b ** c.' },
    ]);
  });

  test('every word of the agreement prints, in order, except a repeat of the title and the name already above it', () => {
    const body = [
      'Termite Bond', '',
      'Customer: Jane Buyer', 'Start date: January 5, 2027', '',
      'THIS IS A MONITORING AND BAITING SERVICE AGREEMENT. IT IS NOT A', 'WARRANTY OR BOND. It includes no retreatment guarantee.', '',
      'Included in the price', '', '- Inspection of every station', '- Bait when the label calls', 'for it', '',
      'Cancellation: either party may cancel.',
    ].join('\n');
    const blocks = contractBodyBlocks(body, { title: 'Termite Bond', recipient: 'Jane Buyer' });
    expect(printed(blocks)).toEqual(words(body.replace('Termite Bond\n', '').replace('Customer: Jane Buyer\n', '')));
    // A capitals sentence that wraps mid-sentence is joined, never half bold.
    expect(blocks[1]).toMatchObject({ type: 'paragraph', text: expect.stringContaining('IT IS NOT A WARRANTY OR BOND.') });
    // A different name in the body is not the one printed above, so it stays.
    expect(printed(contractBodyBlocks(body, { title: 'Termite Bond', recipient: 'Sam Manager' }))).toContain('Buyer');
  });

  test('builds a PDF for a body with bold lines', async () => {
    const buf = await buildContractPDFBuffer({
      ...baseContract,
      contract_text_snapshot: '**RETREATMENT ONLY. THIS WARRANTY DOES NOT COVER DAMAGE REPAIR.**\n\nPlain clause.\n**EXCLUSIONS**\n- Drywood termites.',
    }, customer, { signed: false });
    await isPdf(buf);
  });

  test('builds a review-copy PDF for an unsigned contract', async () => {
    const buf = await buildContractPDFBuffer(baseContract, customer, { signed: false });
    await isPdf(buf);
  });

  const imageCount = (buf) => (buf.toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;

  // A 240×64 PNG with one dark stroke, like the signing page's pad exports.
  async function drawnSignatureDataUrl() {
    const sharp = require('sharp');
    const png = await sharp({ create: { width: 240, height: 64, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
      .composite([{ input: { create: { width: 160, height: 6, channels: 4, background: { r: 27, g: 44, b: 91, alpha: 1 } } }, left: 40, top: 30 }])
      .png().toBuffer();
    return `data:image/png;base64,${png.toString('base64')}`;
  }

  test('builds an executed-copy PDF that stamps the drawn signature above the typed name', async () => {
    const signed = {
      ...baseContract,
      status: 'signed',
      signed_name: 'Jane Buyer',
      recipient_initials: 'JB',
      signed_at: '2026-06-23T15:04:00Z',
      signature_image: await drawnSignatureDataUrl(),
    };
    const withDrawn = await buildContractPDFBuffer(signed, customer, { signed: true });
    await isPdf(withDrawn);
    const typedOnly = await buildContractPDFBuffer({ ...signed, signature_image: null }, customer, { signed: true });
    // More image XObjects than the typed-only copy (the brand logo is an image on both; a PNG with alpha embeds
    // its soft mask as a second image object, so the count is compared, not fixed).
    expect(imageCount(withDrawn)).toBeGreaterThan(imageCount(typedOnly));
    expect(withDrawn.length).toBeGreaterThan(typedOnly.length);
  });

  test('a review copy never prints a drawn signature, and an undecodable image is skipped rather than fatal', async () => {
    const plainReview = await buildContractPDFBuffer(baseContract, customer, { signed: false });
    const review = await buildContractPDFBuffer({ ...baseContract, signature_image: await drawnSignatureDataUrl() }, customer, { signed: false });
    await isPdf(review);
    expect(imageCount(review)).toBe(imageCount(plainReview));
    const garbage = await buildContractPDFBuffer({
      ...baseContract, status: 'signed', signed_name: 'Jane Buyer', signed_at: '2026-06-23T15:04:00Z',
      signature_image: `data:image/png;base64,${Buffer.from('not a png at all').toString('base64')}`,
    }, customer, { signed: true });
    await isPdf(garbage);
  });

  test('the existing annual-agreement title is fully printed above its recipient block', async () => {
    const PDFDocument = require('pdfkit');
    const fragments = [];
    const original = PDFDocument.prototype._fragment;
    const spy = jest.spyOn(PDFDocument.prototype, '_fragment').mockImplementation(function fragment(text, x, y, options) {
      fragments.push({ text: String(text), x, y, size: this._fontSize });
      return original.call(this, text, x, y, options);
    });
    const title = 'Waves Subterranean Termite Protection — Annual Service Agreement';
    try {
      await isPdf(await buildContractPDFBuffer({
        ...baseContract,
        title,
        contract_text_snapshot: 'Approved terms remain complete.',
      }, customer, { signed: false }));
    } finally {
      spy.mockRestore();
    }
    const recipient = fragments.find((fragment) => fragment.text === 'Prepared for');
    expect(recipient).toBeDefined();
    const titleFragments = fragments.filter((fragment) => fragment.x === 40 && fragment.y >= 107 && fragment.y < recipient.y);
    expect(titleFragments.map((fragment) => fragment.text).join('').replace(/\s+/g, ' ').trim()).toBe(title);
    expect(Math.max(...titleFragments.map((fragment) => fragment.y + fragment.size))).toBeLessThan(recipient.y);
  });

  test('builds an executed-copy PDF with signature details', async () => {
    const signed = {
      ...baseContract,
      status: 'signed',
      signed_name: 'Jane Buyer',
      recipient_initials: 'JB',
      signed_at: '2026-06-23T15:04:00Z',
      signer_ip: '203.0.113.5',
      signer_user_agent: 'Mozilla/5.0 (iPhone)',
    };
    const buf = await buildContractPDFBuffer(signed, customer, { signed: true });
    await isPdf(buf);
  });

  test('a bold body keeps the 10.5pt body size on every line after a page break', async () => {
    const PDFDocument = require('pdfkit');
    const sizes = new Map();
    const original = PDFDocument.prototype.text;
    PDFDocument.prototype.text = function text(...args) {
      if (typeof args[0] === 'string' && args[0].startsWith('Clause ')) sizes.set(args[0], this._fontSize);
      return original.apply(this, args);
    };
    try {
      const body = ['**HEADING**', ...Array.from({ length: 300 }, (_, i) => `Clause ${i}.`)].join('\n');
      await isPdf(await buildContractPDFBuffer({ ...baseContract, contract_text_snapshot: body }, customer, { signed: false }));
    } finally {
      PDFDocument.prototype.text = original;
    }
    expect(sizes.size).toBe(300);
    expect([...new Set(sizes.values())]).toEqual([10.5]);
  });

  test('a wrapped line that crosses a page break keeps the body size', async () => {
    const PDFDocument = require('pdfkit');
    const sizes = new Set();
    const original = PDFDocument.prototype._fragment;
    PDFDocument.prototype._fragment = function fragment(text, ...rest) {
      if (/wordy/.test(text)) sizes.add(this._fontSize);
      return original.call(this, text, ...rest);
    };
    try {
      const body = ['**HEADING**', 'wordy '.repeat(6000)].join('\n');
      await isPdf(await buildContractPDFBuffer({ ...baseContract, contract_text_snapshot: body }, customer, { signed: false }));
    } finally {
      PDFDocument.prototype._fragment = original;
    }
    expect([...sizes]).toEqual([10.5]);
  });

  test('does not throw on a long body that spans multiple pages', async () => {
    const long = { ...baseContract, contract_text_snapshot: 'Section.\n\n'.repeat(400) };
    const buf = await buildContractPDFBuffer(long, customer, { signed: false });
    await isPdf(buf);
  });

  test('tolerates a missing customer record (falls back to signed name)', async () => {
    const buf = await buildContractPDFBuffer({ ...baseContract, signed_name: 'Pat Owner' }, {}, {});
    await isPdf(buf);
  });

  test('renders a view-only document-template contract (no signature block)', async () => {
    const viewOnly = {
      ...baseContract,
      title: 'Bora-Care Wood Treatment — Treatment Outline',
      contract_type: 'document_template',
      requires_signature_snapshot: false,
      esign_disclosure_snapshot: null,
    };
    const buf = await buildContractPDFBuffer(viewOnly, customer, {});
    await isPdf(buf);
  });

  test('renders with a recipient-name override', async () => {
    const override = { ...baseContract, contract_type: 'document_template', recipient_name: 'Acme Property Mgmt' };
    const buf = await buildContractPDFBuffer(override, customer, {});
    await isPdf(buf);
  });

  describe('certified-operator countersignature line (termite annual, A-14 owner ruling 2026-09-25)', () => {
    const PDFDocument = require('pdfkit');
    let textSpy;
    beforeEach(() => { textSpy = jest.spyOn(PDFDocument.prototype, 'text'); });
    afterEach(() => { textSpy.mockRestore(); });
    const drawn = () => textSpy.mock.calls.map((call) => String(call[0]));

    const signedAnnual = {
      ...baseContract,
      contract_type: 'document_template',
      document_template_key: 'service_agreement.termite_annual_protection',
      status: 'signed',
      signed_name: 'Jane Buyer',
      signed_at: '2026-09-24T15:04:00Z',
    };

    test('stamps "Certified Operator: <name>, <date>" once countersigned', async () => {
      const buf = await buildContractPDFBuffer({
        ...signedAnnual,
        countersigned_at: '2026-09-25T14:00:00Z',
        countersigner_name: 'Adam Owner',
      }, customer, { signed: true });
      await isPdf(buf);
      expect(drawn()).toContain('Certified Operator: Adam Owner, September 25, 2026');
    });

    test('draws no countersignature line (and no blank operator ink line) before it is countersigned', async () => {
      await buildContractPDFBuffer(signedAnnual, customer, { signed: true });
      await buildContractPDFBuffer({ ...signedAnnual, status: 'sent', signed_name: null, signed_at: null }, customer, { signed: false });
      expect(drawn().some((text) => text.includes('Certified Operator'))).toBe(false);
    });
  });
});
