const {
  isBoraCareReportVisit,
  buildBoraCareSummary,
  boraCareSummaryPdfSignature,
} = require('../services/service-report/boracare-report');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');

describe('boracare-report shared summary builder', () => {
  test('identifies Bora-Care visits and excludes WDO, pre-slab, and termite bait station reports', () => {
    expect(isBoraCareReportVisit({ service: { service_type: 'Bora-Care Wood Treatment Service' } })).toBe(true);
    expect(isBoraCareReportVisit({ data: { serviceKey: 'bora_care' } })).toBe(true);
    expect(isBoraCareReportVisit({
      data: { serviceLine: 'termite', applications: [{ product: { name: 'Bora-Care', epa_reg: '64405-1' } }] },
    })).toBe(true);

    expect(isBoraCareReportVisit({ service: { service_type: 'WDO Inspection Service' } })).toBe(false);
    expect(isBoraCareReportVisit({ service: { service_type: 'Slab Pre-Treat Termite Service' } })).toBe(false);
    expect(isBoraCareReportVisit({
      service: { service_type: 'Termite Bait Station Service' },
      data: { termiteReportV2: { enabled: true } },
    })).toBe(false);
    expect(isBoraCareReportVisit({ service: { service_type: 'Quarterly Pest Control Service' } })).toBe(false);
  });

  test('builds complete factual Bora-Care summary from persisted service_data.boraCare without soil/foam/shield claims', () => {
    const summary = buildBoraCareSummary({
      service: {
        service_type: 'Bora-Care Wood Treatment Service',
        area_serviced_sqft: 1554,
        service_data: {
          completedServiceKey: 'bora_care',
          boraCare: {
            atticFloorSqFt: 1554,
            concentrateAppliedGal: 6.8,
            waterParts: 1,
            concentrateParts: 1,
            applicationMethod: 'wood_spray',
            targetOrganism: 'Drywood termites',
            treatedAreas: ['Attic trusses & rafters', 'Top plates & decking'],
            exclusions: ['Painted/sealed wood excluded', 'Insulation-covered joists'],
            noticeLocation: 'Attic access',
          },
        },
      },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [{
          product: { name: 'Bora-Care', epa_reg: '64405-1' },
          rate: '1',
          rateUnit: 'gal/gal',
          totalAmount: '6.8',
          amountUnit: 'gal',
        }],
      },
    });

    expect(summary).toEqual({
      eyebrow: 'Borate Wood Treatment',
      title: 'Bora-Care Wood Treatment',
      inspectionOnly: false,
      subtitle: 'Applied Bora-Care (EPA 64405-1, 40% borate) to accessible bare wood framing so borate can penetrate raw wood.',
      confirmedAtticSqFt: 1554,
      concentrateGal: 6.8,
      dilutionLabel: '1:1 mix',
      finishedSolutionGal: 13.6,
      applicationMethodLabel: 'Wood spray',
      targetOrganism: 'Drywood termites',
      treatedAreas: ['Attic trusses & rafters', 'Top plates & decking'],
      exclusions: ['Painted/sealed wood excluded', 'Insulation-covered joists'],
      noticeLocation: 'Attic access',
      scopeNote: 'Painted, sealed, or inaccessible wood cannot absorb borate and is outside the treated scope.',
    });

    const copy = [summary.eyebrow, summary.title, summary.subtitle, summary.scopeNote].join(' ');
    expect(copy).not.toMatch(/soil\s+barrier|foam\s+void|shield/i);
    for (const line of [summary.eyebrow, summary.title, summary.subtitle, summary.scopeNote]) {
      expect(customerCopyViolations(line)).toEqual([]);
    }
  });

  test('falls back cleanly to persisted application gallons and omits missing fields', () => {
    const summary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service', area_serviced_sqft: null },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [{
          product: { name: 'Bora-Care', epa_reg: '64405-1' },
          method: 'spot_treatment',
          rate: '1',
          rateUnit: 'gal/gal',
          totalAmount: '896',
          amountUnit: 'fl_oz',
          targets: ['Drywood termites', 'Subterranean termites'],
        }],
      },
    });

    expect(summary.confirmedAtticSqFt).toBeNull();
    expect(summary.concentrateGal).toBe(7);
    expect(summary.dilutionLabel).toBe('1:1 mix');
    expect(summary.finishedSolutionGal).toBe(14);
    expect(summary.applicationMethodLabel).toBeNull();
    expect(summary.targetOrganism).toBeNull();
    expect(summary.treatedAreas).toEqual([]);
    expect(summary.exclusions).toEqual([]);
    expect(summary.noticeLocation).toBeNull();
  });

  test('withholds free-text Bora-Care facts that trigger customerCopyViolations (P1 egress guard)', () => {
    const summary = buildBoraCareSummary({
      service: {
        service_type: 'Bora-Care Wood Treatment Service',
        service_data: {
          boraCare: {
            atticFloorSqFt: 1500,
            concentrateAppliedGal: 6,
            dilutionLabel: '1:1 mix',
            targetOrganism: 'Product is pet-safe',
            treatedAreas: ['Attic trusses', 'Gate code 1234'],
            exclusions: ['Product is pet-safe', 'Painted/sealed wood excluded'],
            noticeLocation: 'Gate code 1234',
          },
        },
      },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [{ product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '6', amountUnit: 'gal' }],
      },
    });

    expect(summary.targetOrganism).toBeNull();
    expect(summary.treatedAreas).toEqual(['Attic trusses']);
    expect(summary.exclusions).toEqual(['Painted/sealed wood excluded']);
    expect(summary.noticeLocation).toBeNull();
  });

  test('aggregates multiple Bora-Care application rows when computing visit totals', () => {
    const summary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, rate: '1', rateUnit: 'gal/gal', totalAmount: '4', amountUnit: 'gal', applicationArea: 'Main attic' },
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, rate: '1', rateUnit: 'gal/gal', totalAmount: '384', amountUnit: 'fl_oz', applicationArea: 'Garage attic' },
        ],
      },
    });

    expect(summary.concentrateGal).toBe(7);
    expect(summary.dilutionLabel).toBe('1:1 mix');
    expect(summary.finishedSolutionGal).toBe(14);
    expect(summary.treatedAreas).toEqual(['Main attic', 'Garage attic']);
  });

  test('omits treatment volume and notice on inspection-only Bora-Care visits', () => {
    const summary = buildBoraCareSummary({
      service: {
        service_type: 'Bora-Care Wood Treatment Service',
        service_data: { boraCare: { atticFloorSqFt: 1500, concentrateAppliedGal: 6, noticeLocation: 'Attic hatch' } },
      },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: false,
        applications: [],
        serviceAreas: ['Attic'],
      },
    });

    expect(summary.inspectionOnly).toBe(true);
    expect(summary.concentrateGal).toBeNull();
    expect(summary.finishedSolutionGal).toBeNull();
    expect(summary.noticeLocation).toBeNull();
    expect(summary.treatedAreas).toEqual(['Attic']);
  });

  test('returns a stable PDF cache signature for Bora-Care visits including product-identified termite records', async () => {
    expect(await boraCareSummaryPdfSignature({ service_type: 'Bora-Care Wood Treatment Service' })).toBe('-bc1');
    expect(await boraCareSummaryPdfSignature({ service_type: 'Termite Treatment', service_data: { completedServiceKey: 'bora_care' } })).toBe('-bc1');
    expect(await boraCareSummaryPdfSignature({ service_type: 'Quarterly Pest Control Service' })).toBe('');
    expect(await boraCareSummaryPdfSignature({ service_type: 'Slab Pre-Treat Termite Service' })).toBe('');

    const makeFakeKnex = (rows) => () => ({
      leftJoin: () => ({
        where: () => ({
          select: () => Promise.resolve(rows),
        }),
      }),
    });
    expect(await boraCareSummaryPdfSignature(
      { id: 'rec-1', service_type: 'Termite Treatment', service_line: 'termite' },
      makeFakeKnex([{ product_name: 'Bora-Care', epa_reg_number: '64405-1' }]),
    )).toBe('-bc1');
    expect(await boraCareSummaryPdfSignature(
      { id: 'rec-2', service_type: 'Termite Treatment', service_line: 'termite' },
      makeFakeKnex([{ product_name: 'Termidor SC', epa_reg_number: '7969-210' }]),
    )).toBe('');
  });
});
