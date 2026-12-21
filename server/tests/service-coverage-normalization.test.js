const {
  DEFAULT_SERVICE_COVERAGE_CONFIG,
  mergeServiceCoverageConfig,
  normalizeCoverageStatus,
  normalizeServiceCoverageLine,
  normalizeServiceCoverage,
} = require('../services/service-report/service-coverage');

describe('service coverage normalization', () => {
  test('areas only returns list-only service coverage', () => {
    const coverage = normalizeServiceCoverage({
      serviceRecordId: 'service-1',
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control Service',
      serviceDate: '2026-05-17',
      propertyAddress: '742 Sample Palm Way, Bradenton, FL 34202',
      serviceAreas: ['Perimeter', 'Entry Points'],
      serviceLocations: [],
      zones: [],
    }, DEFAULT_SERVICE_COVERAGE_CONFIG);

    expect(coverage.enabled).toBe(true);
    expect(coverage.title).toBe('Service Coverage');
    expect(coverage.items).toHaveLength(2);
    expect(coverage.map.available).toBe(false);
    expect(coverage.items[0]).toMatchObject({
      markerLabel: 'A',
      areaName: 'Perimeter',
      customerDescription: 'Exterior perimeter service completed.',
      status: 'completed',
      statusLabel: 'Completed',
    });
  });

  test('areas and map locations share coverage items and preserve marker labels', () => {
    const coverage = normalizeServiceCoverage({
      serviceRecordId: 'service-1',
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control Service',
      serviceAreas: ['Perimeter', 'Entry Points'],
      zones: [
        { id: 'zone-a', letter: 'A', label: 'Perimeter' },
        { id: 'zone-b', letter: 'B', label: 'Entry Points' },
      ],
      serviceLocations: [
        {
          id: 'loc-a',
          zoneId: 'zone-a',
          name: 'Perimeter',
          status: 'serviced',
          geometry: { type: 'LineString', coordinates: [[0.1, 0.1], [0.8, 0.1]] },
        },
        {
          id: 'loc-b',
          zoneId: 'zone-b',
          name: 'Entry Points',
          status: 'serviced',
          geometry: { type: 'Point', coordinates: [0.5, 0.5] },
        },
      ],
    }, DEFAULT_SERVICE_COVERAGE_CONFIG);

    expect(coverage.items).toHaveLength(2);
    expect(coverage.items.map((item) => item.markerLabel)).toEqual(['A', 'B']);
    expect(coverage.items[1].customerDescription).toBe('Entry points inspected and treated.');
    expect(coverage.map.available).toBe(true);
    expect(coverage.map.markers.map((marker) => marker.label)).toEqual(['A', 'B']);
  });

  test('service-line wording avoids pest-only copy', () => {
    const lawn = normalizeServiceCoverage({
      serviceRecordId: 'service-lawn',
      serviceLine: 'lawn',
      serviceType: 'Lawn Fertilization',
      serviceLocations: [{ id: 'front', name: 'Front Lawn', status: 'weed_control_applied' }],
    }, DEFAULT_SERVICE_COVERAGE_CONFIG);
    const termite = normalizeServiceCoverage({
      serviceRecordId: 'service-termite',
      serviceLine: 'termite',
      serviceType: 'Termite Station Service',
      serviceLocations: [{ id: 'station-4', name: 'Station 4', status: 'station_checked' }],
    }, DEFAULT_SERVICE_COVERAGE_CONFIG);

    expect(lawn.title).toBe('Lawn Coverage');
    expect(lawn.intro).toContain('lawn service');
    expect(lawn.items[0].customerDescription).toBe('Weed control applied.');
    expect(termite.title).toBe('Inspection & Treatment Coverage');
    expect(termite.intro).toContain('checked stations');
    expect(termite.items[0]).toMatchObject({
      status: 'checked',
      statusLabel: 'Checked',
      customerDescription: 'Station checked.',
    });
  });

  test('hidden items are not exposed and inaccessible reasons are customer-friendly', () => {
    const coverage = normalizeServiceCoverage({
      serviceRecordId: 'service-1',
      serviceLine: 'pest',
      serviceLocations: [
        { id: 'public', name: 'Backyard', status: 'inaccessible', skippedReason: 'the gate was locked' },
        { id: 'internal', name: 'Internal risk note', status: 'needs_attention', isVisibleToCustomer: false },
      ],
    }, DEFAULT_SERVICE_COVERAGE_CONFIG);

    expect(coverage.items).toHaveLength(1);
    expect(coverage.items[0]).toMatchObject({
      status: 'inaccessible',
      statusLabel: 'Inaccessible',
      customerDescription: 'Technician could not access this area because the gate was locked.',
    });
    expect(coverage.summary).toMatchObject({
      completedCount: 0,
      inspectedCount: 0,
      inaccessibleCount: 1,
      needsAttentionCount: 0,
    });
  });

  test('normalizes broad internal statuses to simple customer labels', () => {
    expect(normalizeCoverageStatus('weed_control_applied')).toBe('completed');
    expect(normalizeCoverageStatus('bait_replaced')).toBe('completed');
    expect(normalizeCoverageStatus('station_checked')).toBe('checked');
    expect(normalizeCoverageStatus('inspection_completed')).toBe('inspected');
    // the plain form — \binspect\b never matched "inspected", which silently
    // classified inspected areas as completed (audit 2026-07-16)
    expect(normalizeCoverageStatus('inspected')).toBe('inspected');
    expect(normalizeCoverageStatus('not_serviced')).toBe('not_serviced');
    expect(normalizeCoverageStatus('needs_follow_up')).toBe('needs_follow_up');
  });

  // 2026-07-16 audit: coverage copy/counts fabricated completion. An
  // inspected/skipped/not-serviced/follow-up area must never be described or
  // counted as completed work.
  describe('coverage never fabricates completion', () => {
    function pestCoverage(locations) {
      return normalizeServiceCoverage({
        serviceRecordId: 'service-1',
        serviceLine: 'pest',
        serviceType: 'Quarterly Pest Control Service',
        serviceAreas: [],
        zones: [],
        serviceLocations: locations,
      }, DEFAULT_SERVICE_COVERAGE_CONFIG);
    }

    test('an inspected area is described as inspected, not "service completed"', () => {
      const coverage = pestCoverage([
        { id: 'loc-1', name: 'Perimeter', status: 'inspected' },
        { id: 'loc-2', name: 'Entry Points', status: 'inspected' },
      ]);
      expect(coverage.items[0].customerDescription).toBe('Perimeter inspected.');
      expect(coverage.items[1].customerDescription).toBe('Entry Points inspected.');
      expect(coverage.items.every((item) => !/completed|treated/i.test(item.customerDescription))).toBe(true);
      expect(coverage.summary).toMatchObject({ completedCount: 0, inspectedCount: 2 });
    });

    test('a lawn area that was only inspected does not claim "Lawn treatment completed."', () => {
      const coverage = normalizeServiceCoverage({
        serviceRecordId: 'service-2',
        serviceLine: 'lawn',
        serviceType: 'Lawn Care Treatment Program',
        serviceAreas: [],
        zones: [],
        serviceLocations: [{ id: 'loc-1', name: 'Back Lawn', status: 'inspected' }],
      }, DEFAULT_SERVICE_COVERAGE_CONFIG);
      expect(coverage.items[0].customerDescription).toBe('Back Lawn inspected.');
    });

    test('skipped and not-serviced areas count as skipped, never completed', () => {
      const coverage = pestCoverage([
        { id: 'loc-1', name: 'Back Gate Zone', status: 'skipped', skippedReason: 'heavy rain' },
        { id: 'loc-2', name: 'Detached Shed', status: 'not_serviced' },
        { id: 'loc-3', name: 'Garage', status: 'needs_follow_up' },
      ]);
      expect(coverage.items[0].customerDescription).toBe('Service was skipped because heavy rain.');
      expect(coverage.items[1].customerDescription).toBe('This area was not serviced on this visit.');
      expect(coverage.items[2].customerDescription).toBe('Technician flagged this area for follow-up.');
      expect(coverage.summary).toMatchObject({
        completedCount: 0,
        skippedCount: 2,
        needsAttentionCount: 1,
      });
    });

    test('termite station semantics survive the reorder', () => {
      const coverage = normalizeServiceCoverage({
        serviceRecordId: 'service-3',
        serviceLine: 'termite',
        serviceType: 'Termite Bait Station Program',
        serviceAreas: [],
        zones: [],
        serviceLocations: [
          { id: 'loc-1', name: 'Station 4', status: 'station_checked' },
          { id: 'loc-2', name: 'Crawlspace', status: 'inspection_completed' },
        ],
      }, DEFAULT_SERVICE_COVERAGE_CONFIG);
      expect(coverage.items[0].customerDescription).toBe('Station checked.');
      expect(coverage.items[1].customerDescription).toBe('Inspection completed.');
    });
  });

  describe('service-line whole-word matching (#16)', () => {
    test.each([
      ['Lawn Aeration', 'lawn'],
      ['Integrated Pest Management', 'pest'],
      ['Fire Ant Treatment', 'pest'],
      ['fire_ant_treatment', 'pest'],
      ['Rat Trapping', 'rodent'],
      ['Rats in Attic', 'rodent'],
      ['Aeration', 'other'],
      ['Plant Health Care', 'other'],
    ])('classifies "%s" as %s', (serviceType, expected) => {
      expect(normalizeServiceCoverageLine(serviceType)).toBe(expected);
    });
  });

  describe('map privacy, precision normalization, and internal tech notes (#3)', () => {
    test('legacy approximate precision reads as exact and unknown values fail closed to hidden', () => {
      expect(mergeServiceCoverageConfig({ mapPrecisionMode: 'approximate' }).mapPrecisionMode).toBe('exact');
      expect(mergeServiceCoverageConfig({ mapPrecisionMode: 'exact' }).mapPrecisionMode).toBe('exact');
      expect(mergeServiceCoverageConfig({ mapPrecisionMode: 'hidden' }).mapPrecisionMode).toBe('hidden');
      expect(mergeServiceCoverageConfig({ mapPrecisionMode: 'bogus_value' }).mapPrecisionMode).toBe('hidden');
      expect(mergeServiceCoverageConfig({ showTechnicianNotesToCustomer: true }).showTechnicianNotesToCustomer).toBe(false);
    });

    test.each([
      ['showMap false', { showMap: false, mapPrecisionMode: 'exact' }],
      ['mapPrecisionMode hidden', { showMap: true, mapPrecisionMode: 'hidden' }],
    ])('strips all coordinates and geometry when %s, and never leaks technician notes', (_label, cfg) => {
      const secretNote = 'INTERNAL_GATE_CODE_998877';
      const report = {
        serviceRecordId: 'service-priv',
        serviceLine: 'pest',
        serviceType: 'Quarterly Pest Control',
        mapCenter: { lat: 27.5123, lng: -82.4321 },
        mapZoom: 19,
        serviceLocations: [
          {
            id: 'loc-1',
            zoneId: 'zone-1',
            name: 'Perimeter',
            status: 'completed',
            technicianNote: secretNote,
            internalDescription: 'INTERNAL_TECH_ONLY_DESC',
            inaccessibleReason: 'Locked back gate',
            showTechnicianNoteToCustomer: true,
            marker: { lat: 27.5123, lng: -82.4321 },
            geometry: { type: 'Point', coordinates: [-82.4321, 27.5123] },
            imageGeometry: { type: 'Point', coordinates: [0.5, 0.5] },
          },
        ],
      };

      const built = normalizeServiceCoverage(report, cfg);
      expect(built.map).toEqual({ available: false, center: null, zoom: null, markers: [], polygons: [], lines: [] });
      for (const item of [...built.items, ...built.groups.flatMap((g) => g.items)]) {
        expect(item.zoneId).toBe('zone-1');
        expect(item.marker).toBeNull();
        expect(item.geometry).toBeNull();
        expect(item.imageGeometry).toBeNull();
        expect(item.polygon).toBeNull();
        expect(item.line).toBeNull();
        expect(item.technicianNote).toBeNull();
        expect(item.internalDescription).toBeNull();
        expect(item.showTechnicianNoteToCustomer).toBe(false);
      }
      const serialized = JSON.stringify(built);
      expect(serialized).not.toContain('27.5123');
      expect(serialized).not.toContain('-82.4321');
      expect(serialized).not.toContain(secretNote);
      expect(serialized).not.toContain('INTERNAL_TECH_ONLY_DESC');

      const noReasons = normalizeServiceCoverage(report, { ...cfg, showInaccessibleReasonsToCustomer: false });
      expect(noReasons.items[0].inaccessibleReason).toBeNull();
      expect(JSON.stringify(noReasons)).not.toContain('Locked back gate');

      // Passthrough pre-built serviceCoverage branch is sanitized the same way.
      const passthrough = normalizeServiceCoverage({ serviceCoverage: normalizeServiceCoverage(report, DEFAULT_SERVICE_COVERAGE_CONFIG) }, cfg);
      expect(passthrough.map).toEqual({ available: false, center: null, zoom: null, markers: [], polygons: [], lines: [] });
      expect(passthrough.items[0].zoneId).toBe('zone-1');
      expect(JSON.stringify(passthrough)).not.toContain('27.5123');
      expect(JSON.stringify(passthrough)).not.toContain(secretNote);
    });
  });
});
