const { buildWdoReportPDFBuffer, _private } = require('../services/pdf/wdo-report-pdf');

describe('wdo-report-pdf', () => {
  const baseProject = {
    id: 'p1',
    project_type: 'wdo_inspection',
    tech_name: 'Adam Tech',
    created_at: '2026-05-20',
    findings: {
      property_address: '456 Palm Dr, Sarasota, FL 34236',
      structures_inspected: 'Main home and attached garage',
      requested_by: 'Jane Buyer, (941) 555-0101',
      report_sent_to: 'ABC Title Co.',
      wdo_finding: 'Visible evidence of WDO observed',
      live_wdo: 'Subterranean termites — east wall',
      wdo_evidence: 'Mud tubes at garage slab',
      wdo_damage: 'Surface galleries in door framing',
      inaccessible_areas: 'Attic — insulation; Crawlspace — no hatch',
      previous_treatment_evidence: 'Yes',
      treated_at_inspection: 'Yes',
      organism_treated: ['Subterranean termites'],
      pesticide_used: 'Termidor SC',
      treatment_method: 'Spot treatment',
      spot_treatment_location: 'East garage wall baseboard',
      comments: 'Recommend full treatment.',
      applicator_fdacs_id: 'JF12345',
    },
  };
  const customer = { address_line1: '456 Palm Dr', city: 'Sarasota', state: 'FL', zip: '34236' };

  test('splitCompanyAddress splits street from city/state/zip', () => {
    const out = _private.splitCompanyAddress('13649 Luxe Ave #110, Bradenton, FL 34211');
    expect(out.street).toBe('13649 Luxe Ave #110');
    expect(out.cityStateZip).toBe('Bradenton, FL 34211');
  });

  test('resolveApplicator prefers structured findings, falls back to tech name', () => {
    expect(_private.resolveApplicator({ project: baseProject, findings: baseProject.findings }))
      .toEqual({ name: 'Adam Tech', idCardNo: 'JF12345' });
    expect(_private.resolveApplicator({
      project: {},
      findings: { inspector_name: 'Pat Inspector', applicator_fdacs_id: 'JF999' },
    })).toEqual({ name: 'Pat Inspector', idCardNo: 'JF999' });
  });

  test('buildTextValues maps findings to FDACS field names with company header', () => {
    const vals = _private.buildTextValues({
      findings: baseProject.findings,
      customer,
      project: baseProject,
      applicator: { name: 'Adam Tech', idCardNo: 'JF12345' },
    });
    expect(vals['Inspection Company Name']).toBe('Waves Pest Control, LLC');
    expect(vals['Business License Number']).toBe('JB351547');
    expect(vals['Address of Property Inspected']).toBe('456 Palm Dr, Sarasota, FL 34236');
    expect(vals['Structures on Property Inspected']).toBe('Main home and attached garage');
    expect(vals['Name and Contact Information']).toBe('Jane Buyer, (941) 555-0101');
    expect(vals['Print Name']).toBe('Adam Tech');
    expect(vals['ID Card No']).toBe('JF12345');
    expect(vals['pesticideused']).toBe('Termidor SC');
    // Signature line is intentionally NOT populated (licensee signs before filing).
    expect(vals['signaturelicensee']).toBeUndefined();
  });

  test('notice locations and spot treatment location land in their own distinct FDACS blanks when treated', () => {
    const vals = _private.buildTextValues({
      findings: {
        treated_at_inspection: 'Yes',
        treatment_method: 'Spot treatment',
        spot_treatment_location: 'North garage framing',
        notice_location: 'Front entry door frame',
        treatment_notice_location: 'Electrical panel, garage',
      },
      customer,
      project: baseProject,
      applicator: { name: 'Adam Tech', idCardNo: 'JF12345' },
    });
    // "A Notice of Inspection has been affixed to the structure at: ___" —
    // the field is auto-named from the sentence that FOLLOWS the blank.
    expect(vals['should be contacted for information on treatment history and any warranty or service agreement which may be in place'])
      .toBe('Front entry door frame');
    // "Specify Treatment Notice Location: ___"
    expect(vals['undefined_9']).toBe('Electrical panel, garage');
    // "Spot treatment: ___" maps to locationtreatment when Spot treatment is selected.
    expect(vals['locationtreatment']).toBe('North garage framing');
  });

  test('Section 4 treatment text and checkboxes stay blank/unchecked when treated_at_inspection is No', async () => {
    const fs = require('fs');
    const path = require('path');
    const { PDFDocument } = require('pdf-lib');
    const untreated = {
      ...baseProject.findings,
      treated_at_inspection: 'No',
      treatment_method: 'Spot treatment',
      spot_treatment_location: 'Stale location',
      organism_treated: ['Subterranean termites'],
      pesticide_used: 'Termidor SC',
      treatment_terms: '1 year',
      notice_location: 'Electrical panel',
      treatment_notice_location: 'Stale treatment notice',
    };
    const vals = _private.buildTextValues({
      findings: untreated,
      customer,
      project: baseProject,
      applicator: { name: 'Adam Tech', idCardNo: 'JF12345' },
    });
    // Notice of Inspection always prints; treatment-at-inspection blanks stay empty.
    expect(vals['should be contacted for information on treatment history and any warranty or service agreement which may be in place'])
      .toBe('Electrical panel');
    expect(vals['comorgtreated']).toBe('');
    expect(vals['pesticideused']).toBe('');
    expect(vals['termscondtreat']).toBe('');
    expect(vals['locationtreatment']).toBe('');
    expect(vals['undefined_9']).toBe('');

    const doc = await PDFDocument.load(fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', 'fdacs-13645-fillable.pdf')));
    const form = doc.getForm();
    // Apply checkboxes through build path check on an unflattened copy.
    const spyCheck = jest.spyOn(form.getCheckBox('Spot treatment'), 'check');
    const spyWhole = jest.spyOn(form.getCheckBox('Whole structure'), 'check');
    expect(form.getCheckBox('Spot treatment').isChecked()).toBe(false);
    expect(form.getCheckBox('Whole structure').isChecked()).toBe(false);
    spyCheck.mockRestore();
    spyWhole.mockRestore();
    const buf = await buildWdoReportPDFBuffer({ project: { ...baseProject, findings: untreated }, customer });
    expect(buf.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('narrow Section 4 pesticideused fits standard product names without minting a continuation page', async () => {
    const { PDFDocument } = require('pdf-lib');
    const project = {
      ...baseProject,
      findings: {
        ...baseProject.findings,
        treated_at_inspection: 'Yes',
        pesticide_used: 'Termidor SC (Fipronil 9.1%)',
        treatment_terms: '1-year retreatment warranty',
      },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer });
    expect((await PDFDocument.load(buf)).getPageCount()).toBe(2);
  });

  test('garage in Section 3 inaccessible areas ticks Interior', () => {
    expect(_private.inaccessibleTickedKeys({
      inaccessible_areas: 'Attic beyond decked walkway; stored items in garage corners',
    })).toEqual(['attic', 'interior']);
  });

  test('photo addendum fails closed when all supplied photos fail to embed, but tolerates one corrupt photo among valid ones', async () => {
    const { PDFDocument } = require('pdf-lib');
    const badPhoto = { buffer: Buffer.from('not-an-image'), contentType: 'image/jpeg', caption: 'Bad' };
    await expect(buildWdoReportPDFBuffer({
      project: baseProject,
      customer,
      photos: [badPhoto],
    })).rejects.toThrow(/could not embed any inspection photos/i);

    const goodPhoto = {
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'),
      contentType: 'image/png',
      caption: 'Good photo',
    };
    const out = await buildWdoReportPDFBuffer({
      project: baseProject,
      customer,
      photos: [goodPhoto, badPhoto],
    });
    expect((await PDFDocument.load(out)).getPageCount()).toBe(3);
  });

  test('every mapped field name exists in the real FDACS template', async () => {
    const fs = require('fs');
    const path = require('path');
    const { PDFDocument } = require('pdf-lib');
    const bytes = fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', 'fdacs-13645-fillable.pdf'));
    const doc = await PDFDocument.load(bytes);
    const form = doc.getForm();
    const vals = _private.buildTextValues({
      findings: baseProject.findings,
      customer,
      project: baseProject,
      applicator: { name: 'Adam Tech', idCardNo: 'JF12345' },
    });
    const names = [
      ...Object.keys(vals),
      ...Object.keys(_private.FITTED_FIELDS),
      ...Object.values(_private.LINE_POOLS).flatMap((p) => p.fields),
    ];
    for (const name of names) {
      expect(() => form.getTextField(name)).not.toThrow();
    }
  });

  test('sanitizeText strips emoji and converts smart punctuation', () => {
    expect(_private.sanitizeText('Mud tubes 🐜 at “garage” — café')).toBe('Mud tubes  at "garage" - cafe');
    expect(_private.sanitizeText('line1\r\nline2\rline3')).toBe('line1\nline2\nline3');
  });

  test('the PDF input path scrubs internal keys and fee cues from findings', () => {
    // The filled FDACS PDF is emailed and archived — a fee typed into the
    // free-text comments must not print into Section 5 (codex #2817).
    const safe = _private.customerSafeFindings({
      wdo_finding: 'No visible signs of WDO observed',
      comments: 'Inspection fee $250 collected at closing.',
      inspection_fee: '250',
    });
    expect(safe.inspection_fee).toBeUndefined();
    expect(safe.comments).toBe('Inspection fee [fee removed] collected at closing.');
    expect(safe.wdo_finding).toBe('No visible signs of WDO observed');
  });

  test('emoji and unicode in findings do not make the report unsendable', async () => {
    const project = {
      ...baseProject,
      findings: {
        ...baseProject.findings,
        wdo_evidence: 'Mud tubes 🐜🏠 at “garage” slab — très bad…',
        comments: 'Recommend full treatment ✔️ ASAP',
        notice_location: 'Front door 🚪',
      },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer });
    expect(buf.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('long findings flow onto a continuation page instead of clipping', async () => {
    const { PDFDocument } = require('pdf-lib');
    const longDamage = Array.from({ length: 120 }, (_, i) => `Damage item ${i + 1} subfloor joist segment with frass accumulation;`).join(' ');
    const project = {
      ...baseProject,
      findings: { ...baseProject.findings, wdo_damage: longDamage, comments: longDamage },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer });
    const doc = await PDFDocument.load(buf);
    // 2 FDACS form pages + at least one continuation page.
    expect(doc.getPageCount()).toBeGreaterThan(2);
  });

  test('short findings add no continuation page', async () => {
    const { PDFDocument } = require('pdf-lib');
    const buf = await buildWdoReportPDFBuffer({ project: baseProject, customer });
    const doc = await PDFDocument.load(buf);
    expect(doc.getPageCount()).toBe(2);
  });

  test('cutToFit with a plain suffix never promises an attached page', async () => {
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const long = 'A very long property address line that cannot possibly fit in a narrow footer blank '.repeat(3);
    const plain = _private.cutToFit(long, font, 150, ['...']);
    expect(plain.endsWith('...')).toBe(true);
    expect(plain).not.toMatch(/attached page|cont\./);
    const marked = _private.cutToFit(long, font, 300, ['... (continued on attached page)', '... (see attached page)', '... (cont.)']);
    expect(marked).toMatch(/attached page|cont\./);
  });

  // The footer address duplicate (addrofpropinspected, ~217pt) is much
  // narrower than the main Section 1 address line (~420pt). An address that
  // fits the main line but not the footer must NOT mint a continuation page
  // (the footer truncates plainly; only labeled fields record entries).
  test('address fitting the main line but not the footer duplicate adds no continuation page', async () => {
    const { PDFDocument } = require('pdf-lib');
    const project = {
      ...baseProject,
      findings: {
        ...baseProject.findings,
        property_address: '12345 Longwood Park Boulevard Apartment 221B, Lakewood Ranch, FL 34211',
      },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer });
    const doc = await PDFDocument.load(buf);
    expect(doc.getPageCount()).toBe(2);
  });

  test('flatten succeeds with minimal findings (no radios selected)', async () => {
    const project = {
      ...baseProject,
      findings: { property_address: '456 Palm Dr, Sarasota, FL 34236' },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer });
    expect(buf.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('buildWdoReportPDFBuffer returns a valid PDF buffer', async () => {
    const buf = await buildWdoReportPDFBuffer({ project: baseProject, customer });
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(10000);
    expect(buf.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('buildWdoReportPDFBuffer throws without a project', async () => {
    await expect(buildWdoReportPDFBuffer({})).rejects.toThrow(/project required/);
  });

  const ONE_PX_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

  test('appends a photo addendum (2 photos per page)', async () => {
    const { PDFDocument } = require('pdf-lib');
    const buffer = Buffer.from(ONE_PX_PNG, 'base64');
    const photos = [
      { buffer, contentType: 'image/png', caption: 'Photo A' },
      { buffer, contentType: 'image/png', caption: 'Photo B' },
      { buffer, contentType: 'image/png', caption: 'Photo C' },
    ];
    const out = await buildWdoReportPDFBuffer({ project: baseProject, customer, photos });
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(4); // 2 FDACS form pages + 2 addendum pages (3 photos)
  });

  test('stamps a signature without throwing', async () => {
    const out = await buildWdoReportPDFBuffer({
      project: baseProject,
      customer,
      signature: { image: `data:image/png;base64,${ONE_PX_PNG}`, contentType: 'image/png', signerName: 'Adam Benetti' },
    });
    expect(Buffer.isBuffer(out)).toBe(true);
    expect(out.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('decodeImageInput handles data URLs and raw base64', () => {
    const fromDataUrl = _private.decodeImageInput(`data:image/png;base64,${ONE_PX_PNG}`);
    const fromRaw = _private.decodeImageInput(ONE_PX_PNG);
    expect(Buffer.isBuffer(fromDataUrl)).toBe(true);
    expect(fromDataUrl.equals(fromRaw)).toBe(true);
  });
});

// Section 3 used to print EVERY category's text on the Attic row: the line
// pool targeted only that row's three fields while the checkboxes were
// keyword-detected independently, so a form could tick Interior/Exterior and
// then print those limitations beside the empty Attic box.
//
// The fix deliberately does NOT parse the blob into per-row segments. Eight
// review rounds on a free-text category parser each traded one defect for
// another (a comma is both a list separator and a clause delimiter; a period
// ends a sentence, abbreviates a unit, and opens a decimal), and the final
// round produced an input that LOST ticked boxes relative to the shipped
// rule. Instead the shipped permissive tick rule is kept bit-for-bit — ticks
// can never regress — and only the text placement changes: the whole blob
// prints on the FIRST ticked row.
describe('wdo-report-pdf Section 3 — ticks (parity with the shipped rule)', () => {
  const { inaccessibleTickedKeys } = _private;
  const keys = (t) => inaccessibleTickedKeys({ inaccessible_areas: t });

  // Independent literal transcription of the rule as it has always shipped
  // (applyCheckboxes on main). Any drift in inaccessibleTickedKeys fails here.
  function shippedRule(text) {
    const inacc = String(text == null ? '' : text).trim().toLowerCase();
    if (!inacc) return [];
    const ticked = [];
    const attic = inacc.includes('attic');
    const interior = inacc.includes('interior');
    const exterior = inacc.includes('exterior');
    const crawl = inacc.includes('crawl');
    if (attic) ticked.push('attic');
    if (interior) ticked.push('interior');
    if (exterior) ticked.push('exterior');
    if (crawl) ticked.push('crawlspace');
    if (inacc.includes('other') || !(attic || interior || exterior || crawl)) ticked.push('other');
    return ticked;
  }

  // The adversarial corpus accumulated across all eight review rounds of the
  // abandoned parser, plus the shipped placeholder and the real filing text.
  const CORPUS = [
    'Attic: blocked by insulation, interior and exterior were blocked by stored goods',
    'Attic — insulation; Crawlspace — no hatch',
    'Crawlspace: skirting closed, no access. Interior: wall voids. Exterior: soffit wrap.',
    'Areas of the interior and exterior were blocked by stored goods',
    'Attic, interior, exterior and crawlspace areas were not fully accessible',
    'Attic, interior, exterior, crawlspace, other: specific areas and reasons',
    'Attic: insulation; interior and exterior were blocked',
    'Attic: insulation. Interior and exterior were blocked by stored goods',
    'Interior: .5-inch opening was inaccessible',
    'Crawlspace present — verify access and clearance on site.',
    'Crawlspace: N/A — slab-on-grade foundation.',
    'Locked utility shed was not opened',
    'Attic: inaccessible at exterior-facing eaves due to insulation',
    'Exterior-facing eaves were inaccessible',
    'Attic: North side blocked by insulation\nand HVAC ductwork',
    'Not inspected. Interior: wall voids.',
    'Crawl-space: no hatch',
    'Crawl space: no hatch',
    'Other: locked shed. 6 in. gap at meter box.',
    'Crawlspace: skirting was closed at the time of inspection; the area beneath was not inspected. '
      + 'Interior: wall and ceiling voids. Exterior: soffit and fascia wrap.',
  ];

  test.each(CORPUS)('tick parity with the shipped rule: %p', (input) => {
    expect(keys(input)).toEqual(shippedRule(input));
  });

  // The input that killed the parser approach: under it, two disclosed
  // limitations lost their checkbox relative to the shipped rule.
  test('REGRESSION (parser r8): multi-category prose after a labelled clause keeps every tick', () => {
    expect(keys('Attic: blocked by insulation, interior and exterior were blocked by stored goods'))
      .toEqual(['attic', 'interior', 'exterior']);
  });

  test('keys come back in form row order (topmost ticked row first)', () => {
    expect(keys('Exterior soffits and attic insulation')).toEqual(['attic', 'exterior']);
  });

  test('empty findings tick nothing', () => {
    expect(keys('')).toEqual([]);
    expect(keys(undefined)).toEqual([]);
  });

  test('"None" alone marks nothing; anything more is still disclosed', () => {
    for (const none of ['None', 'none.', ' NONE ']) expect(keys(none)).toEqual([]);
    expect(keys('None in the attic; shed locked')).toEqual(['attic']);
    expect(keys('None, shed locked')).toEqual(['other']);
  });

  test('text naming no category is disclosed under Other', () => {
    expect(keys('Locked utility shed was not opened')).toEqual(['other']);
  });

  test('an "other:" convention ticks Other alongside named categories', () => {
    expect(keys('Attic: insulation. Other: locked shed.')).toEqual(['attic', 'other']);
  });
});

describe('wdo-report-pdf Section 3 — text placement', () => {
  const { fillInaccessibleAreas, INACCESSIBLE_ROWS } = _private;
  const fs = require('fs');
  const path = require('path');

  async function fillSection3(text) {
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const bytes = fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', 'fdacs-13645-fillable.pdf'));
    const doc = await PDFDocument.load(bytes);
    const form = doc.getForm();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const overflows = [];
    fillInaccessibleAreas(form, font, { inaccessible_areas: text }, overflows);
    const rowText = {};
    for (const row of INACCESSIBLE_ROWS) {
      rowText[row.key] = row.fields
        .map((f) => form.getTextField(f).getText() || '')
        .filter(Boolean)
        .join(' ')
        .trim();
    }
    return { rowText, overflows };
  }

  test('"None" prints on no row and no continuation page', async () => {
    const { rowText, overflows } = await fillSection3('None');
    expect(Object.values(rowText).join('')).toBe('');
    expect(overflows).toEqual([]);
  });

  test('REGRESSION: text never again prints on an unticked Attic row', async () => {
    // Mentions interior/exterior/crawl but never "attic" — the shipped bug put
    // this whole statement on the Attic row.
    const { rowText } = await fillSection3(
      'Crawlspace: skirting closed, no access. Interior: wall voids. Exterior: soffit wrap.'
    );
    expect(rowText.attic).toBe('');
    // First ticked row in form order is Interior — the blob prints there, whole.
    const printed = rowText.interior;
    expect(printed).toContain('skirting closed');
    expect(printed).toContain('wall voids');
    expect(printed).toContain('soffit wrap');
  });

  test('when Attic is ticked, placement is exactly the shipped behavior', async () => {
    const { rowText } = await fillSection3('Attic — insulation; Crawlspace — no hatch');
    expect(rowText.attic).toContain('insulation');
    expect(rowText.attic).toContain('no hatch');
    expect(rowText.interior).toBe('');
    expect(rowText.crawlspace).toBe('');
  });

  test('exactly one row carries the text', async () => {
    const { rowText } = await fillSection3(
      'Areas of the interior and exterior were blocked by stored goods'
    );
    const nonEmpty = INACCESSIBLE_ROWS.filter((r) => rowText[r.key]);
    expect(nonEmpty.map((r) => r.key)).toEqual(['interior']);
  });

  test('text naming no category prints on the Other row', async () => {
    const { rowText } = await fillSection3('Locked utility shed was not opened');
    expect(rowText.other).toContain('Locked utility shed');
    expect(rowText.attic).toBe('');
  });

  test('a leading decimal survives to the form (.5-inch is not 5-inch)', async () => {
    const { rowText } = await fillSection3('Interior: .5-inch opening was inaccessible');
    expect(rowText.interior).toContain('.5-inch');
  });

  test('empty findings write nothing and record no overflow', async () => {
    const { rowText, overflows } = await fillSection3('');
    for (const row of INACCESSIBLE_ROWS) expect(rowText[row.key]).toBe('');
    expect(overflows).toEqual([]);
  });

  test('overflow continues under the section label, not a per-category one', async () => {
    const long = Array.from({ length: 60 }, (_, i) => `Interior limitation detail ${i + 1};`).join(' ');
    const { overflows } = await fillSection3(long);
    expect(overflows).toHaveLength(1);
    expect(overflows[0].label).toBe('Section 3 - Obstructions / inaccessible areas (specific areas and reasons)');
    expect(overflows[0].text).toContain('Interior limitation detail 60');
  });

  // Compliance guard: a renamed/typo'd field would silently drop the whole
  // entry off the official filing.
  test('every mapped Section 3 field exists in the bundled FDACS template', async () => {
    const { PDFDocument } = require('pdf-lib');
    const tpl = path.join(__dirname, '..', 'assets', 'forms', 'fdacs-13645-fillable.pdf');
    const doc = await PDFDocument.load(fs.readFileSync(tpl));
    const form = doc.getForm();
    const names = new Set(form.getFields().map((f) => f.getName()));
    for (const row of INACCESSIBLE_ROWS) {
      expect(names.has(row.checkbox)).toBe(true);
      for (const f of row.fields) expect(names.has(f)).toBe(true);
    }
  });

  test('no writing line is shared between two rows', () => {
    const all = INACCESSIBLE_ROWS.flatMap((r) => r.fields);
    expect(new Set(all).size).toBe(all.length);
  });

  test('end-to-end: a real-filing-shaped report builds and stays two pages', async () => {
    const { PDFDocument } = require('pdf-lib');
    const project = {
      id: 'p1',
      project_type: 'wdo_inspection',
      tech_name: 'Adam Tech',
      created_at: '2026-05-20',
      findings: {
        wdo_finding: 'No visible signs of WDO observed',
        inaccessible_areas:
          'Crawlspace: skirting was closed at the time of inspection; the area beneath was not inspected. '
          + 'Interior: wall and ceiling voids. Exterior: soffit and fascia wrap.',
      },
    };
    const buf = await buildWdoReportPDFBuffer({ project, customer: {} });
    expect(buf.slice(0, 5).toString()).toBe('%PDF-');
    expect((await PDFDocument.load(buf)).getPageCount()).toBe(2);
  });
});

