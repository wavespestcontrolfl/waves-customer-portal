// pdfkit fallback parity for structured proposal sections (slice 1A-i).
// The browser-rendered EstimateProposalDocument is the primary renderer, but
// EVERY render failure serves this pdfkit document instead — so the fallback
// must carry the same agreement content: property scope, corrective work
// (whose amounts are inside the totals), customer responsibilities, and the
// structured commercial terms (pre-push codex P0/P1 on the 1A-i diff).

const zlib = require('zlib');

// The embedded logo is a ~1MB binary image stream whose bytes can collide
// with the naive stream-slicing below — the assertions here are about TEXT
// operators, so drop the logo (the headerBar text fallback renders instead).
jest.mock('../services/pdf/brand-logo', () => ({ getLogoBuffer: () => null }));

const {
  buildEstimateProposalEmailAttachment,
  buildEstimateProposalPDFBuffer,
} = require('../services/pdf/estimate-pdf');

// pdfkit deflate-compresses content streams and writes text as hex-encoded
// TJ arrays split at kern pairs (`[<5045> 20 <5354>] TJ`). Inflate each
// stream, then decode every hex segment and rejoin the segments of one TJ
// array so a kerned phrase reads back as the contiguous string it renders as.
function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const streams = [];
  // pdfkit writes `stream\n<bytes>\nendstream`. Do NOT swallow an optional \r
  // before the closing `\nendstream`: when the deflate stream's last byte (the
  // Adler-32 low byte) is 0x0D, that would drop it, inflateSync would throw
  // "unexpected end of file", and the helper would return no text at all. Which
  // fixtures hit that depends on the rendered bytes (e.g. the printed date), so
  // it failed on one calendar day only.
  const re = /stream\r?\n([\s\S]*?)\nendstream/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    try {
      streams.push(zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'));
    } catch {
      streams.push(match[1]);
    }
  }
  const decodeHex = (hex) => Buffer.from(hex, 'hex').toString('latin1');
  const lines = [];
  for (const stream of streams) {
    for (const tj of stream.matchAll(/\[((?:<[0-9a-fA-F]+>|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ/g)) {
      const segments = [...tj[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((seg) => decodeHex(seg[1]));
      lines.push(segments.join(''));
    }
    for (const tj of stream.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)) {
      lines.push(decodeHex(tj[1]));
    }
    for (const tj of stream.matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)) {
      lines.push(tj[1]);
    }
  }
  return lines.join('\n');
}

const STRUCTURED_ESTIMATE = {
  id: 'fixture-estimate-1a',
  customer_name: 'Morgan Example',
  address: '600 Sample Plaza Dr, Sarasota, FL 34299',
  created_at: '2026-08-01T15:00:00Z',
  estimate_data: {
    proposal: {
      enabled: true,
      title: 'Commercial Service Proposal',
      preparedFor: 'Morgan Example',
      propertyAddress: '600 Sample Plaza Dr, Sarasota, FL 34299',
      taxRate: 0.07,
      terms: 'Interior visits beyond the schedule are billed per visit.',
      buildings: [{
        name: 'Service location',
        lineItems: [{ description: 'Quarterly pest control', unitPrice: 120, frequency: 'quarterly', taxable: true }],
      }],
      propertyScope: { items: [{ label: 'Units', value: '4 residential units, tenant-occupied' }] },
      correctiveWork: [{
        label: 'German roach cleanout — Units 2 & 4',
        amount: 450,
        taxable: true,
        includes: ['Crack & crevice treatment in both kitchens'],
      }],
      customerResponsibilities: ['Provide unit access with 24-hour tenant notice'],
      commercialTerms: {
        validDays: 30,
        paymentTerms: 'net30',
        initialTermMonths: 0,
        cancellation: '30-day written notice, no cancellation fee',
      },
    },
  },
};

describe('estimate-pdf structured sections (fallback parity)', () => {
  test('fallback document renders every structured section the React document shows', async () => {
    const buffer = await buildEstimateProposalPDFBuffer(STRUCTURED_ESTIMATE, { billsPerApplication: false });
    expect(buffer.slice(0, 5).toString('latin1')).toBe('%PDF-');
    const text = extractPdfText(buffer);

    // Property scope
    expect(text).toContain('PROPERTY SCOPE');
    expect(text).toContain('4 residential units, tenant-occupied');
    // Corrective work rows + includes
    expect(text).toContain('CORRECTIVE WORK');
    expect(text).toContain('German roach cleanout');
    expect(text).toContain('Crack & crevice treatment in both kitchens');
    // Customer responsibilities
    expect(text).toContain('CUSTOMER RESPONSIBILITIES');
    expect(text).toContain('Provide unit access with 24-hour tenant notice');
    // Structured terms as lines + demoted free-text terms. validDays never
    // renders — expires_at is the only validity date (codex 1A-i r1).
    expect(text).toContain('Payment: Net-30');
    expect(text).not.toContain('Proposal valid: 30 days from issue');
    expect(text).toContain('Initial term: None');
    expect(text).toContain('Interior visits beyond the schedule are billed per visit.');
  });

  test('free termite station setup prints "No charge", with no $0.00 in either price column', async () => {
    const { priced, free } = require('./helpers/free-station-setup-estimate');
    const text = extractPdfText(await buildEstimateProposalPDFBuffer(free, { billsPerApplication: false }));
    expect(text).toMatch(/Station/);
    expect(text.match(/No charge/g)).toHaveLength(1);
    expect(text).not.toContain('$0.00');
    expect(extractPdfText(await buildEstimateProposalPDFBuffer(priced, { billsPerApplication: false }))).not.toContain('No charge');
  });

  test('free station setup still prints beside a discounted one-time total', async () => {
    const { free } = require('./helpers/free-station-setup-estimate');
    const quote = JSON.parse(JSON.stringify(free));
    quote.estimate_data.result.oneTime.items.push({ name: 'Wasp Nest Removal', service: 'wasp', price: 100 });
    quote.onetime_total = 90;
    const text = extractPdfText(await buildEstimateProposalPDFBuffer(quote, { billsPerApplication: false }));
    expect(text).toContain('$90.00');
    expect(text.match(/No charge/g)).toHaveLength(1);
    expect(text).not.toContain('$0.00');
  });

  test('the yearly termite fee prints as one yearly price, never a month of it', async () => {
    const { priced, free } = require('./helpers/free-station-setup-estimate');
    const { buildPricingBundle } = require('../routes/estimate-public');
    for (const estimate of [priced, free]) {
      const bundle = await buildPricingBundle(estimate);
      const livePricing = { bundle, snapshotHit: false, defaultCandidate: bundle.frequencies[0] };
      const text = extractPdfText(await buildEstimateProposalPDFBuffer(estimate, { billsPerApplication: true, livePricing }));
      expect(text).toContain('1 application/yr');
      expect(text).toContain('$249.00');
      expect(text).not.toContain('$20.75');
    }
  });

  test('authored terms suppress the canned callback-guarantee line (terms govern — parity with React/SSR)', async () => {
    const structured = await buildEstimateProposalPDFBuffer(STRUCTURED_ESTIMATE, { billsPerApplication: false });
    expect(extractPdfText(structured)).not.toContain('callback guarantee between scheduled visits');
    const legacyNoTerms = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          enabled: true,
          title: 'Commercial Service Proposal',
          buildings: STRUCTURED_ESTIMATE.estimate_data.proposal.buildings,
        },
      },
    };
    // An authored (enabled) proposal is commercial, and commercial scope is
    // terms-neutral (AGENTS.md estimate truth scope), so even without
    // authored terms it prints no canned callback guarantee.
    const untouched = await buildEstimateProposalPDFBuffer(legacyNoTerms, { billsPerApplication: false });
    expect(extractPdfText(untouched)).not.toContain('callback guarantee between scheduled visits');
    // The rate-review disclosure follows the same rule: never beside
    // authored terms, never on an authored (commercial) proposal.
    expect(extractPdfText(structured)).not.toContain('Rate reviewed yearly');
    expect(extractPdfText(untouched)).not.toContain('Rate reviewed yearly');
  });

  test.each([
    ['rodent', [{ displayName: 'Rodent Bait Stations', monthlyPrice: 40 }], [{ service: 'rodent_bait', name: 'Rodent Bait Stations' }]],
    ['pest + rodent', [{ displayName: 'Pest Control', monthlyPrice: 55 }, { displayName: 'Rodent Bait Stations', monthlyPrice: 40 }],
      [{ service: 'pest_control', name: 'Pest Control' }, { service: 'rodent_bait', name: 'Rodent Bait Stations' }]],
  ])('a synthesized %s proposal is terms-neutral: no canned callback guarantee', async (_name, lineItems, recurringServices) => {
    const neutral = {
      id: `synthesized-${_name.replace(/\W+/g, '-')}`,
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 95,
      annual_total: 1140,
      onetime_total: 0,
      estimate_data: { lineItems, result: { recurringServices } },
    };
    const text = extractPdfText(await buildEstimateProposalPDFBuffer(neutral, { billsPerApplication: false }));
    expect(text).toContain('Rodent Bait Stations');
    expect(text).not.toContain('callback guarantee between scheduled visits');
  });

  test.each(['Termite trenching', 'WDO inspection'])(
    'a mixed recurring-pest + %s proposal keeps its priced scope but suppresses the fallback guarantee',
    async (oneTimeDescription) => {
      const mixed = {
        ...STRUCTURED_ESTIMATE,
        estimate_data: {
          proposal: {
            enabled: true,
            title: 'Residential Service Proposal',
            buildings: [{
              name: 'Service location',
              lineItems: [
                { description: 'Quarterly pest control', unitPrice: 120, frequency: 'quarterly', taxable: false },
                { description: oneTimeDescription, unitPrice: 1200, frequency: 'one_time', taxable: false },
              ],
            }],
          },
        },
      };
      const buffer = await buildEstimateProposalPDFBuffer(mixed, { billsPerApplication: false });
      const text = extractPdfText(buffer);
      expect(text).toContain('Quarterly pest control');
      expect(text).toContain(oneTimeDescription);
      expect(text).toContain('$1,200.00');
      expect(text).not.toContain('callback guarantee between scheduled visits');
    },
  );

  test('disabled retained termite itemization suppresses guarantees based on the rows the PDF actually renders', async () => {
    const retainedTermite = {
      id: 'disabled-termite-beside-current-pest',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 55,
      annual_total: 660,
      onetime_total: 0,
      estimate_data: {
        // These are the ordinary page's current rows. Its policy correctly
        // sees pest only, but normalizeProposal renders the retained stored
        // itemization below, so document policy must classify that itemization.
        result: { recurringServices: [{ service: 'pest_control', name: 'Pest Control' }] },
        proposal: {
          enabled: false,
          buildings: [{
            name: 'Service location',
            note: 'Retained inspection scope',
            lineItems: [{ description: 'Termite trenching', unitPrice: 1200, frequency: 'one_time', taxable: false }],
          }],
        },
      },
    };

    const text = extractPdfText(await buildEstimateProposalPDFBuffer(retainedTermite, { billsPerApplication: false }));
    expect(text).toContain('Termite trenching');
    expect(text).toContain('$1,200.00');
    expect(text).toContain('Retained inspection scope');
    expect(text).not.toContain('callback guarantee between scheduled visits');
    expect(text).not.toContain('Rate reviewed yearly');
  });

  test('text extraction survives a content stream whose last deflate byte is 0x0D (clock pinned to the date that hit it)', async () => {
    // With this fixture id and the printed date October 13, 2026 the deflate
    // stream ends in 0x0D; the old extractor dropped that byte and read no text.
    jest.useFakeTimers({
      now: new Date('2026-10-13T16:00:00Z'),
      doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'],
    });
    try {
      const text = extractPdfText(await buildEstimateProposalPDFBuffer({
        id: 'disabled-termite-beside-current-pest',
        customer_name: 'Pat Example',
        address: '123 Palm Way',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        estimate_data: {
          result: { recurringServices: [{ service: 'pest_control', name: 'Pest Control' }] },
          proposal: {
            enabled: false,
            buildings: [{
              name: 'Service location',
              note: 'Retained inspection scope',
              lineItems: [{ description: 'Termite trenching', unitPrice: 1200, frequency: 'one_time', taxable: false }],
            }],
          },
        },
      }, { billsPerApplication: false }));
      expect(text).toContain('October 13, 2026');
      expect(text).toContain('Termite trenching');
    } finally {
      jest.useRealTimers();
    }
  });

  test('billing.withholdRateReviewTerms forces the rate review line off (the /pdf route could not prove its evidence durable)', async () => {
    const pest = {
      id: 'ordinary-current-pest',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 55,
      annual_total: 660,
      onetime_total: 0,
      estimate_data: {
        lineItems: [{ displayName: 'Pest Control', monthlyPrice: 55 }],
        result: { recurringServices: [{ service: 'pest_control', name: 'Pest Control' }] },
      },
    };
    const withheld = extractPdfText(await buildEstimateProposalPDFBuffer(pest, { billsPerApplication: false, withholdRateReviewTerms: true }));
    expect(withheld).toContain('Pest Control');
    expect(withheld).toContain('callback guarantee between scheduled visits');
    expect(withheld).not.toContain('Rate reviewed yearly');
  });

  test('an ordinary synthesized pest proposal keeps its callback guarantee and price', async () => {
    const pest = {
      id: 'ordinary-current-pest',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 55,
      annual_total: 660,
      onetime_total: 0,
      estimate_data: {
        lineItems: [{ displayName: 'Pest Control', monthlyPrice: 55 }],
        result: { recurringServices: [{ service: 'pest_control', name: 'Pest Control' }] },
      },
    };

    const text = extractPdfText(await buildEstimateProposalPDFBuffer(pest, { billsPerApplication: false }));
    expect(text).toContain('Pest Control');
    expect(text).toContain('$55.00');
    expect(text).toContain('callback guarantee between scheduled visits');
    // Annual rate review disclosure (owner ruling 2026-09-30) prints beside
    // the recurring residential plan terms. (The typographic apostrophe in
    // "days’" is WinAnsi 0x92 in the extracted stream, so match up to it.)
    expect(text).toContain('Rate reviewed yearly after 12 months, 30 days');
  });

  // codex #5434 r2 P1: a frozen (accepted / declined) document keeps the
  // terms the customer saw — the disclosure rides only when the recorded
  // acceptance carried the sentence.
  test('an ACCEPTED pest proposal prints the disclosure only when its acceptance record carried it; a declined one never does', async () => {
    const { RATE_REVIEW_SENTENCE } = require('../services/acceptance-terms-text');
    const base = {
      id: 'frozen-pest',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 55,
      annual_total: 660,
      onetime_total: 0,
      estimate_data: {
        lineItems: [{ displayName: 'Pest Control', monthlyPrice: 55 }],
        result: { recurringServices: [{ service: 'pest_control', name: 'Pest Control' }] },
      },
    };
    // Accepted before the disclosure existed (an older acceptance snapshot, or none): frozen on the old terms.
    const oldAcceptance = { termsText: 'Accepting authorizes these services at the price shown.\nServices — at the price and frequency shown, until you cancel. No contract.', termsVersion: 'v2026-09', acceptedAt: '2026-09-01T15:00:00Z' };
    let text = extractPdfText(await buildEstimateProposalPDFBuffer({ ...base, status: 'accepted' }, { billsPerApplication: false, acceptance: oldAcceptance }));
    expect(text).toContain('Pest Control');
    expect(text).not.toContain('Rate reviewed yearly');
    text = extractPdfText(await buildEstimateProposalPDFBuffer({ ...base, status: 'accepted' }, { billsPerApplication: false, acceptance: null }));
    expect(text).not.toContain('Rate reviewed yearly');
    // Accepted under the 'plan' drawer: the record proves the customer read it.
    const planAcceptance = { ...oldAcceptance, termsText: `${oldAcceptance.termsText} ${RATE_REVIEW_SENTENCE}`, termsVersion: 'v2026-10' };
    text = extractPdfText(await buildEstimateProposalPDFBuffer({ ...base, status: 'accepted' }, { billsPerApplication: false, acceptance: planAcceptance }));
    expect(text).toContain('Rate reviewed yearly after 12 months, 30 days');
    // Declined: historical, never restated.
    text = extractPdfText(await buildEstimateProposalPDFBuffer({ ...base, status: 'declined' }, { billsPerApplication: false }));
    expect(text).not.toContain('Rate reviewed yearly');
    // Accepted with NO drawer snapshot (gate off / annual prepay) but the
    // accept's own document stamp (codex r3 P1): the line stays.
    text = extractPdfText(await buildEstimateProposalPDFBuffer({ ...base, status: 'accepted', estimate_data: { ...base.estimate_data, rateReviewDisclosedAtAccept: true } }, { billsPerApplication: false, acceptance: null }));
    expect(text).toContain('Rate reviewed yearly after 12 months, 30 days');
  });

  test('a synthesized lawn proposal carries the rate-review disclosure without the pest-only callback line', async () => {
    const lawn = {
      id: 'ordinary-current-lawn',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 85,
      annual_total: 1020,
      onetime_total: 0,
      estimate_data: {
        lineItems: [{ displayName: 'Lawn Care Program', monthlyPrice: 85 }],
        result: { recurringServices: [{ service: 'lawn_care', name: 'Lawn Care Program' }] },
      },
    };

    const text = extractPdfText(await buildEstimateProposalPDFBuffer(lawn, { billsPerApplication: false }));
    expect(text).toContain('Lawn Care Program');
    expect(text).not.toContain('callback guarantee between scheduled visits');
    expect(text).toContain('Rate reviewed yearly after 12 months, 30 days');
  });

  test('a tree & shrub row the browser document cannot classify by name still prints the disclosure here — the one server decision both renderers read (codex #5434 r1 P1)', async () => {
    const ornamental = {
      id: 'ordinary-current-ornamental',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 85,
      annual_total: 1020,
      onetime_total: 0,
      estimate_data: {
        lineItems: [{ displayName: 'Ornamental Care Program', monthlyPrice: 85 }],
        result: { recurringServices: [{ service: 'tree_shrub', name: 'Ornamental Care Program' }] },
      },
    };

    const text = extractPdfText(await buildEstimateProposalPDFBuffer(ornamental, { billsPerApplication: false }));
    expect(text).toContain('Ornamental Care Program');
    expect(text).toContain('Rate reviewed yearly after 12 months, 30 days');
  });

  test('a one-time-only pest proposal has no scheduled visits: no canned callback guarantee', async () => {
    const oneTime = {
      id: 'synthesized-one-time-pest',
      customer_name: 'Pat Example',
      address: '123 Palm Way',
      monthly_total: 0,
      annual_total: 0,
      onetime_total: 189,
      estimate_data: {
        proposal: {
          enabled: false,
          buildings: [{ name: 'Service location', lineItems: [
            { description: 'One-Time Pest Control', unitPrice: 189, frequency: 'one_time', taxable: false },
          ] }],
        },
      },
    };
    const text = extractPdfText(await buildEstimateProposalPDFBuffer(oneTime, { billsPerApplication: false }));
    expect(text).toContain('One-Time Pest Control');
    expect(text).not.toContain('callback guarantee between scheduled visits');
    // No recurring line ⇒ no rate to review ⇒ no disclosure.
    expect(text).not.toContain('Rate reviewed yearly');
  });

  test('the email attachment entry point applies the same no-guarantee policy', async () => {
    const mixed = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          enabled: true,
          buildings: [{
            name: 'Service location',
            lineItems: [
              { description: 'Quarterly pest control', unitPrice: 120, frequency: 'quarterly', taxable: false },
              { description: 'Termite trenching', unitPrice: 1200, frequency: 'one_time', taxable: false },
            ],
          }],
        },
      },
    };
    const attachment = await buildEstimateProposalEmailAttachment(mixed, { billsPerApplication: false });
    const attachmentText = extractPdfText(Buffer.from(attachment.content, 'base64'));
    expect(attachmentText).not.toContain('callback guarantee between scheduled visits');
    expect(attachmentText).not.toContain('Rate reviewed yearly');
  });

  test('an oversized corrective row (12 long bullets) paginates instead of overflowing (codex #3297 r2)', async () => {
    const oversized = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          ...STRUCTURED_ESTIMATE.estimate_data.proposal,
          correctiveWork: [{
            label: 'Full-building corrective program',
            amount: 2500,
            taxable: false,
            includes: Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: ${'detailed remediation work described at length '.repeat(4).trim()}`),
          }],
        },
      },
    };
    const buffer = await buildEstimateProposalPDFBuffer(oversized, { billsPerApplication: false });
    expect(buffer.slice(0, 5).toString('latin1')).toBe('%PDF-');
    const text = extractPdfText(buffer);
    expect(text).toContain('Full-building corrective program');
    expect(text).toContain('Step 12:');
    // Multi-page output — the bullets flow across pages via the continuation
    // header instead of one indivisible over-page row.
    expect((buffer.toString('latin1').match(/\/Type \/Page[^s]/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  test('programs-mode proposal renders the programs block in the fallback (slice 1A-ii)', async () => {
    const programsEstimate = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          enabled: true,
          title: 'Commercial Service Proposal',
          buildings: [],
          programs: [{
            service: 'pest',
            label: 'Quarterly pest program',
            frequencyPerYear: 4,
            pricePerApplication: 120,
            inclusions: ['4 scheduled applications per year'],
            exclusions: ['Termite treatment — separate program'],
            buildings: [{ name: 'Tower A' }],
          }],
        },
      },
    };
    const buffer = await buildEstimateProposalPDFBuffer(programsEstimate, { billsPerApplication: false });
    const text = extractPdfText(buffer);
    expect(text).toContain('SERVICE PROGRAMS');
    expect(text).toContain('Quarterly pest program');
    expect(text).toContain('4 applications per year');
    expect(text).toContain('Covers: Tower A');
    expect(text).toContain('Not included (quoted separately): Termite treatment');
    // Programs carry authored inclusions — no canned guarantee beside them.
    expect(text).not.toContain('callback guarantee between scheduled visits');
  });

  test('legacy proposal renders no structured section labels', async () => {
    const legacy = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          enabled: true,
          title: 'Commercial Service Proposal',
          buildings: STRUCTURED_ESTIMATE.estimate_data.proposal.buildings,
        },
      },
    };
    const buffer = await buildEstimateProposalPDFBuffer(legacy, { billsPerApplication: false });
    const text = extractPdfText(buffer);
    expect(text).not.toContain('PROPERTY SCOPE');
    expect(text).not.toContain('CORRECTIVE WORK');
    expect(text).not.toContain('CUSTOMER RESPONSIBILITIES');
  });

  test('a non-zero tax rate prints a tax row with the rate and amount; rate 0 prints none', async () => {
    // taxable quarterly 120 x 4 = 480/yr + taxable corrective 450 => 930 x 7% = 65.10
    const taxed = extractPdfText(await buildEstimateProposalPDFBuffer(STRUCTURED_ESTIMATE, { billsPerApplication: false }));
    expect(taxed).toContain('Sales tax (7.00%)');
    expect(taxed).toContain('$65.10');
    const untaxed = structuredClone(STRUCTURED_ESTIMATE);
    untaxed.estimate_data.proposal.taxRate = 0;
    const text = extractPdfText(await buildEstimateProposalPDFBuffer(untaxed, { billsPerApplication: false }));
    expect(text).not.toContain('Sales tax (');
  });
});

describe('pdfkit fallback — page-boundary contracts', () => {
  const ACCEPTANCE = {
    recordId: 'ACC-ABCD1234',
    termsVersion: 'v2026-09',
    termsText: 'Accepting authorizes these services at the price shown.\nServices — until you cancel. No contract.\nAccepting — counts as your signature.',
    acceptedAt: '2026-08-28T10:35:00Z',
    ipMasked: '203.0.x.x',
    device: 'iPhone · Safari',
  };

  test('prints the verbatim recorded text + stamp when a record is supplied', async () => {
    const buffer = await buildEstimateProposalPDFBuffer(STRUCTURED_ESTIMATE, { acceptance: ACCEPTANCE });
    const text = extractPdfText(buffer);
    expect(text).toContain('SERVICE & PAYMENT AUTHORIZATION');
    expect(text).toContain('Accepting authorizes these services at the price shown.');
    expect(text).toContain('Accepting');
    expect(text).toContain('Terms v2026-09');
    expect(text).toContain('Record ACC-ABCD1234');
    expect(text).toContain('IP 203.0.x.x');
  });

  // Per-page text: pdfkit writes one content stream per page, so the
  // heading and the stamp must land in the SAME stream for any page fill.
  function extractPdfPages(buffer) {
    const raw = buffer.toString('latin1');
    const pages = [];
    // Same stream slicing as extractPdfText: never swallow a \r before \nendstream.
    const re = /stream\r?\n([\s\S]*?)\nendstream/g;
    let match;
    while ((match = re.exec(raw)) !== null) {
      let inflated;
      try { inflated = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'); } catch { continue; }
      const parts = [];
      for (const tj of inflated.matchAll(/\[((?:<[0-9a-fA-F]+>|-?\d+(?:\.\d+)?|\s)+)\]\s*TJ/g)) {
        parts.push([...tj[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((seg) => Buffer.from(seg[1], 'hex').toString('latin1')).join(''));
      }
      if (parts.length) pages.push(parts.join('\n'));
    }
    return pages;
  }

  test('a long-title continuation repeats the line-item table header after its measured masthead', async () => {
    const title = 'Comprehensive Multi-Property Pest Management and Exterior Rodent Monitoring Service Proposal for 2026';
    const estimate = {
      ...STRUCTURED_ESTIMATE,
      estimate_data: {
        proposal: {
          ...STRUCTURED_ESTIMATE.estimate_data.proposal,
          title,
          buildings: [{
            name: 'Service location',
            lineItems: Array.from({ length: 36 }, (_, index) => ({
              description: `Recurring pest service area ${index + 1}`,
              unitPrice: 120,
              frequency: 'monthly',
              taxable: false,
            })),
          }],
        },
      },
    };

    const pages = extractPdfPages(await buildEstimateProposalPDFBuffer(estimate, { billsPerApplication: false }));
    const tablePages = pages.filter((page) => page.includes('DESCRIPTION'));
    expect(tablePages).toHaveLength(2);
    expect(tablePages[1]).toContain('Comprehensive Multi-Property Pest Management');
    expect(tablePages[1]).toContain('Service Proposal for 2026');
    expect(tablePages[1]).toContain('continued');
    expect(tablePages[1]).toContain('Recurring pest service area');
  });

  test('the block is never split across a page boundary, whatever precedes it', async () => {
    for (const pad of [0, 300, 600, 900, 1200, 1500, 1800]) {
      const estimate = {
        ...STRUCTURED_ESTIMATE,
        estimate_data: {
          ...STRUCTURED_ESTIMATE.estimate_data,
          proposal: { ...STRUCTURED_ESTIMATE.estimate_data.proposal, terms: `${STRUCTURED_ESTIMATE.estimate_data.proposal.terms} ${'Operator term text. '.repeat(pad / 20)}`.trim() },
        },
      };
      const pages = extractPdfPages(await buildEstimateProposalPDFBuffer(estimate, { acceptance: ACCEPTANCE }));
      const withHeading = pages.filter((t) => t.includes('SERVICE & PAYMENT AUTHORIZATION'));
      expect(withHeading).toHaveLength(1);
      expect(withHeading[0]).toContain('Record ACC-ABCD1234');
      expect(withHeading[0]).toContain('Accepting authorizes these services at the price shown.');
    }
  });

  test('renders exactly as before when no record is supplied', async () => {
    const buffer = await buildEstimateProposalPDFBuffer(STRUCTURED_ESTIMATE, {});
    const text = extractPdfText(buffer);
    expect(text).not.toContain('SERVICE & PAYMENT AUTHORIZATION');
    expect(text).not.toContain('Accepted electronically');
  });
});
