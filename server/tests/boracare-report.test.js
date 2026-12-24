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
      treatmentState: 'treated',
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

  test('the general area serviced is never called a confirmed attic floor', () => {
    const summary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service', area_serviced_sqft: 900 },
      data: { serviceLine: 'termite', treatmentPerformed: true, serviceRecord: { area_serviced_sqft: 900 }, applications: [] },
    });
    expect(summary.confirmedAtticSqFt).toBeNull();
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

    // Mixed dilution rates across Bora-Care rows withhold derived shared dilution & mixed volume
    const mixedRates = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, rate: '1', rateUnit: 'gal/gal', totalAmount: '4', amountUnit: 'gal' },
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, rate: '0.5', rateUnit: 'gal/gal', totalAmount: '3', amountUnit: 'gal' },
        ],
      },
    });
    expect(mixedRates.concentrateGal).toBe(7);
    expect(mixedRates.dilutionLabel).toBeNull();
    expect(mixedRates.finishedSolutionGal).toBeNull();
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
    expect(await boraCareSummaryPdfSignature({ service_type: 'Bora-Care Wood Treatment Service' })).toBe('-bc2');
    expect(await boraCareSummaryPdfSignature({ service_type: 'Termite Treatment', service_data: { completedServiceKey: 'bora_care' } })).toBe('-bc2');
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
    )).toBe('-bc2');
    expect(await boraCareSummaryPdfSignature(
      { id: 'rec-2', service_type: 'Termite Treatment', service_line: 'termite' },
      makeFakeKnex([{ product_name: 'Termidor SC', epa_reg_number: '7969-210' }]),
    )).toBe('');
  });

  test('enforces authoritative EPA reg, underscore exclusions, mixed-unit withholding, application-area precedence, and unknown-outcome handling', () => {
    // Underscore canonical keys & frozen bait snapshot are excluded
    expect(isBoraCareReportVisit({ service: { service_key: 'termite_bait_station', service_type: 'Bora-Care' } })).toBe(false);
    expect(isBoraCareReportVisit({ service: { service_key: 'wdo_inspection', service_type: 'WDO Inspection' } })).toBe(false);
    expect(isBoraCareReportVisit({ service: { service_key: 'termite_slab_pretreat', service_type: 'Termite Slab Pretreat' } })).toBe(false);
    expect(isBoraCareReportVisit({ service: { service_key: 'termite_pretreatment', service_type: 'Termite Pretreatment' } })).toBe(false);
    expect(isBoraCareReportVisit({
      service: { service_type: 'Termite Treatment', service_data: { typedReportSnapshot: { type: 'termite_bait_station' } } },
    })).toBe(false);

    // Populated unrelated EPA reg never falls through to name matching
    expect(isBoraCareReportVisit({
      service: { service_type: 'Termite Treatment', service_line: 'termite' },
      data: { serviceLine: 'termite', applications: [{ product: { name: 'Bora-Care', epa_reg: '99999-1' } }] },
    })).toBe(false);

    // Milliliters convert cleanly; unresolved units withhold the total rather than understating
    const mlSummary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, rate: '1', rateUnit: 'gal/gal', totalAmount: '3785.41', amountUnit: 'ml', applicationArea: 'Attic trusses' },
        ],
        serviceAreas: ['Exterior perimeter'],
      },
    });
    expect(mlSummary.concentrateGal).toBe(1);
    expect(mlSummary.treatedAreas).toEqual(['Attic trusses']);

    // The visit's own areas stand in only when no other product was used: they can be that product's.
    const areasOf = (others) => buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite', treatmentPerformed: true, serviceAreas: ['Exterior perimeter'],
        applications: [{ product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '1', amountUnit: 'gal' }, ...others],
      },
    }).treatedAreas;
    expect(areasOf([])).toEqual(['Exterior perimeter']);
    expect(areasOf([{ product: { name: 'Another product', epa_reg: '99999-1' } }])).toEqual([]);

    const unresolvedSummary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '4', amountUnit: 'gal' },
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '2', amountUnit: 'buckets' },
        ],
      },
    });
    expect(unresolvedSummary.concentrateGal).toBeNull();

    // Missing amount on one Bora-Care row withholds total rather than understating
    const missingAmountSummary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: {
        serviceLine: 'termite',
        treatmentPerformed: true,
        applications: [
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '4', amountUnit: 'gal' },
          { product: { name: 'Bora-Care', epa_reg: '64405-1' }, totalAmount: '', amountUnit: 'gal' },
        ],
      },
    });
    expect(missingAmountSummary.concentrateGal).toBeNull();

    // treatmentPerformed=true with empty applications preserves unknown state (never false inspection-only)
    const emptyTreatedSummary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: { serviceLine: 'termite', treatmentPerformed: true, applications: [], serviceAreas: ['Attic'] },
    });
    expect(emptyTreatedSummary.inspectionOnly).toBe(false);
    expect(emptyTreatedSummary.treatmentState).toBe('unknown');
    expect(emptyTreatedSummary.treatedAreas).toEqual([]);

    // Unknown treatmentPerformed (e.g. productsLoadFailed) preserves neutral copy without claiming treatment or inspection-only
    const unknownSummary = buildBoraCareSummary({
      service: { service_type: 'Bora-Care Wood Treatment Service' },
      data: { serviceLine: 'termite', treatmentPerformed: null, applications: [] },
    });
    expect(unknownSummary.inspectionOnly).toBe(false);
    expect(unknownSummary.subtitle).not.toMatch(/Applied Bora-Care|without borate/i);
  });
});
