jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql) => sql);
  mock.transaction = jest.fn(async (cb) => cb(mock));
  return mock;
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/service-report/report-data', () => ({
  buildReportV1Data: jest.fn(),
  attachLawnWateringCloseOut: jest.fn(),
  stripLiveOnlyScheduleFields: jest.fn(),
  stripLiveOnlyReportProductCopy: jest.fn(),
  PIN_NO_ASSESSMENT: 'none',
  lawnAssessmentPdfSignature: jest.fn(() => ''),
  resolveCanonicalLawnRender: jest.fn(),
  resolveProjectReportPreviewFields: jest.fn(),
  completedProtocolActionLabels: jest.fn(() => []),
  completedProtocolActionEntries: jest.fn(() => []),
}));

jest.mock('../services/service-report/dynamic-context', () => ({
  buildServiceReportDynamicContext: jest.fn(async ({ mode }) => ({ mode })),
}));

jest.mock('../services/service-report/cross-sell', () => ({
  buildReportCrossSell: jest.fn(async () => null),
}));

jest.mock('../services/referral-share', () => ({
  buildReferralPreviewForCustomer: jest.fn(async () => null),
}));

const express = require('express');
const db = require('../models/db');
const { buildReportV1Data } = require('../services/service-report/report-data');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { buildSpecialtyVisualV2, sanitizeSpecialtyText } = require('../services/service-report/specialty-visuals-v2');
const reportsRouter = require('../routes/reports-public');

function makeChain(overrides = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    join: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue(1),
    insert: jest.fn().mockResolvedValue([1]),
    then(resolve, reject) {
      return Promise.resolve([]).then(resolve, reject);
    },
    catch(reject) {
      return Promise.resolve([]).catch(reject);
    },
    ...overrides,
  };
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/reports', reportsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const VALID_TOKEN = '1234567890abcdef1234567890abcdef';

describe('Phase 4A Specialty Living Visuals', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('never emits on mode !== live, preview=true, WDO, Pre-Slab, Core 6 V2 dashboards, or Mister Refill/Design riders', () => {
    const baseInput = {
      data: {
        serviceLine: 'rodent',
        serviceType: 'Rodent Exclusion',
        typedReport: { type: 'rodent_exclusion', findings: [] },
      },
      service: { id: 'sr-1', service_type: 'Whole-Home Rodent Exclusion' },
    };
    expect(buildSpecialtyVisualV2({ ...baseInput, mode: 'pdf' })).toBeNull();
    expect(buildSpecialtyVisualV2({ ...baseInput, mode: 'static' })).toBeNull();
    expect(buildSpecialtyVisualV2({ ...baseInput, mode: 'sms_preview' })).toBeNull();
    expect(buildSpecialtyVisualV2({ ...baseInput, mode: 'live', preview: true })).toBeNull();

    // WDO & Pre-Slab hard fences
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      data: { typedReport: { type: 'wdo_inspection' }, serviceType: 'WDO Inspection' },
    })).toBeNull();
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      data: { typedReport: { type: 'pre_treatment_termite_certificate' }, serviceType: 'Pre-Slab Soil Treatment' },
    })).toBeNull();

    // Waves Mister Refill / Design billing riders excluded
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'mosquito_misting_refill', service_type: 'Mosquito Misting Refill' },
      data: { serviceType: 'Mosquito Misting Refill' },
    })).toBeNull();
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'misting_design_visit', service_type: 'Misting System Design Visit' },
      data: { serviceType: 'Misting System Design Visit' },
    })).toBeNull();

    // Core 6 V2 dashboards excluded
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      data: { serviceLine: 'rodent', pestReportV2: { enabled: true }, typedReport: { type: 'rodent_exclusion' } },
    })).toBeNull();
    expect(buildSpecialtyVisualV2({
      mode: 'live',
      data: { serviceLine: 'lawn', reportV2: { enabled: true } },
    })).toBeNull();
  });

  test('rodent exclusion grants 1-Year Guarantee ONLY on confirmed whole-home exclusion, never spot seals', () => {
    const wholeHome = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Whole-Home Rodent Exclusion' },
      data: {
        serviceLine: 'rodent',
        typedReport: {
          type: 'rodent_exclusion',
          findings: [
            { fieldKey: 'entry_points_addressed', customerValueParts: ['AC line penetration', 'Garage door gaps'] },
            { fieldKey: 'exclusion_work_completed', customerValueParts: ['Permanent exclusion repair'] },
            { fieldKey: 'remaining_concerns', customerValueParts: ['No remaining concerns observed'] },
          ],
        },
      },
    });
    expect(wholeHome.family).toBe('rodent_suite');
    expect(wholeHome.subtype).toBe('exclusion');
    expect(wholeHome.guaranteeBadge).toMatchObject({ active: true, label: '1-Year Exclusion Warranty' });
    expect(wholeHome.remainingConcerns).toEqual([]);

    const spotSeal = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Exclusion - Spot Seal' },
      data: {
        serviceLine: 'rodent',
        typedReport: {
          type: 'rodent_exclusion',
          findings: [
            { fieldKey: 'entry_points_addressed', customerValueParts: ['Vent / screen opening'] },
            { fieldKey: 'exclusion_work_completed', customerValueParts: ['Temporary seal'] },
          ],
        },
      },
    });
    expect(spotSeal.guaranteeBadge).toBeNull();
    expect(spotSeal.scopeNote).toContain('Targeted spot seals');
  });

  test('rodent trapping preserves initialSetup & disputed counts and uses check-only wording', () => {
    const setupDisputed = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Trapping Setup' },
      data: {
        serviceLine: 'rodent',
        typedReport: { type: 'rodent_trapping', findings: [] },
        stationMap: {
          available: true,
          program: 'trapping',
          initialSetup: true,
          setupCountVerified: false,
          summary: { total: 8, checked: 8, activity: 0 },
        },
      },
    });
    expect(setupDisputed.subtype).toBe('trapping');
    expect(setupDisputed.summaryLine).toBe('Trap placement locations documented');
    expect(setupDisputed.summaryLine).not.toMatch(/8/);
    expect(setupDisputed.guaranteeBadge).toBeNull();

    const install = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Bait Stations' },
      data: {
        serviceLine: 'rodent',
        typedReport: { type: 'rodent_bait_station', findings: [] },
        stationMap: { available: true, program: 'rodent', summary: { total: 2, checked: 2, installed: true } },
      },
    });
    expect(install.summaryLine).toBe('2 stations installed this visit');

    const partialChecks = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Monitoring' },
      data: {
        serviceLine: 'rodent',
        typedReport: { type: 'rodent_bait_station', findings: [] },
        stationMap: { available: true, program: 'rodent', summary: { total: 10, checked: 6 } },
      },
    });
    expect(partialChecks.summaryLine).toBe('6 of 10 monitoring stations checked this visit');

    const zeroChecks = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Monitoring' },
      data: {
        serviceLine: 'rodent',
        typedReport: { type: 'rodent_bait_station', findings: [] },
        stationMap: { available: true, program: 'rodent', summary: { total: 8, checked: 0 } },
      },
    });
    expect(zeroChecks.summaryLine).toBe('Monitoring program documented on this visit');
  });

  test('waves_mister builds animated reservoir/nozzle/schedule visual for service & install', () => {
    const visual = buildSpecialtyVisualV2({
      mode: 'live',
      service: {
        service_key: 'mosquito_misting_service',
        service_type: 'Waves Mister Monthly Service',
        misting_calibration: { tankLevelPct: 84, mistTimes: ['06:15', '19:45'], nozzleCount: 18, zones: ['Pool Deck', 'Patio'] },
      },
      data: { serviceType: 'Waves Mister Monthly Service' },
    });
    expect(visual).toMatchObject({
      family: 'waves_mister',
      subtype: 'service',
      tankLevelPct: 84,
      tankStatusLabel: '84% Reservoir Fill',
      nozzleCount: 18,
      scheduleLabels: ['6:15 AM', '7:45 PM'],
      zoneLabels: ['Pool Deck', 'Patio'],
    });
  });

  test('bed_bug builds interactive 21-day timeline and enforces whole-home guarantee guard', () => {
    const targeted = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Bed Bug Treatment - Single Room' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'bed_bug',
          findings: [
            { fieldKey: 'treatment_method', customerValueParts: ['Hybrid heat + chemical treatment'] },
            { fieldKey: 'areas_treated', customerValueParts: ['Guest bedroom', 'Mattress / box spring'] },
            { fieldKey: 'customer_prep', customerValueParts: ['Dry bedding on high heat'] },
            { fieldKey: 'prep_status', customerValueParts: ['Completed'] },
          ],
        },
      },
    });
    expect(targeted.family).toBe('bed_bug');
    expect(targeted.stages.map((s) => s.id)).toEqual(['day1', 'day14', 'day21']);
    expect(targeted.guaranteeBadge).toBeNull();

    const wholeHome = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Whole-Home Bed Bug Elimination' },
      data: {
        serviceLine: 'pest',
        typedReport: { type: 'bed_bug', findings: [] },
      },
    });
    expect(wholeHome.guaranteeBadge).toMatchObject({ active: true, label: 'Whole-Home Bed Bug Coverage' });
  });

  test('flea builds lifecycle curve + checklist and sanitizeSpecialtyText strips access codes / safety claims', () => {
    expect(sanitizeSpecialtyText('Garage. Gate code is 1234', { fallback: '' })).toBe('');
    expect(sanitizeSpecialtyText('This pesticide is safe around pets', { fallback: '' })).toBe('');

    const visual = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Flea Service' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'flea',
          findings: [
            { fieldKey: 'areas_treated', customerValueParts: ['Carpet / rugs', 'Gate code 1234 area'] },
            { fieldKey: 'customer_prep', customerValueParts: ['Vacuum daily for 2 weeks', 'Treat pets through veterinarian'] },
          ],
        },
      },
    });
    expect(visual.family).toBe('flea');
    expect(visual.stages).toHaveLength(3);
    expect(visual.treatedAreas).toEqual(['Carpet / rugs']);
    expect(visual.checklist).toEqual(['Vacuum daily for 2 weeks', 'Treat pets through veterinarian']);

    const commercialFlea = buildSpecialtyVisualV2({
      mode: 'live',
      commercialPartner: { enabled: true },
      service: { service_type: 'Commercial Flea Service' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'flea',
          findings: [{ fieldKey: 'customer_prep', customerValueParts: ['Keep pets away from carpet'] }],
        },
      },
    });
    expect(JSON.stringify(commercialFlea)).not.toMatch(/\bpets?\b|\bhome\b/i);
  });

  test('GET /reports/:token/data attaches specialtyVisualV2 on mode=live and omits on mode=pdf', async () => {
    buildReportV1Data.mockResolvedValue({
      reportVersion: 'service_report_v1',
      serviceLine: 'pest',
      serviceType: 'Bed Bug Treatment',
      typedReport: {
        type: 'bed_bug',
        findings: [{ fieldKey: 'treatment_method', customerValueParts: ['Heat treatment'] }],
      },
      applications: [],
    });
    db.mockImplementation((table) => {
      if (table === 'service_records') {
        return makeChain({
          first: jest.fn().mockResolvedValue({
            id: 'sr-bb-1',
            customer_id: 'cust-1',
            service_type: 'Bed Bug Treatment',
            report_template_version: 'service_report_v1',
          }),
        });
      }
      return makeChain();
    });

    await withServer(async (baseUrl) => {
      const liveRes = await fetch(`${baseUrl}/reports/${VALID_TOKEN}/data`);
      expect(liveRes.status).toBe(200);
      const liveBody = await liveRes.json();
      expect(liveBody.specialtyVisualV2).toMatchObject({ family: 'bed_bug' });

      const pdfRes = await fetch(`${baseUrl}/reports/${VALID_TOKEN}/data?mode=pdf`);
      expect(pdfRes.status).toBe(200);
      const pdfBody = await pdfRes.json();
      expect(pdfBody.specialtyVisualV2).toBeUndefined();
    });
  });

  test('Codex P2 guards: inspection-only exclusion/bed_bug/flea do not emit treatment claims, IGR requires evidence, setup uses checked count, and mister loads misting_calibrations', async () => {
    // 1. Inspection-only rodent exclusion never claims reinforced entry zones
    const inspRodent = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Whole-Home Rodent Exclusion' },
      data: {
        serviceLine: 'rodent',
        typedReport: {
          type: 'rodent_exclusion',
          findings: [
            { fieldKey: 'entry_points_addressed', customerValueParts: ['Soffit gap'] },
            { fieldKey: 'exclusion_work_completed', customerValueParts: ['Inspection only'] },
          ],
        },
      },
    });
    expect(inspRodent.inspectionOnly).toBe(true);
    expect(inspRodent.guaranteeBadge).toBeNull();
    expect(inspRodent.subtitle).not.toMatch(/reinforced/i);

    // 1b. Dead Rodent Removal not-found preserves search/odor outcome instead of claiming disinfection cleanup
    const notFoundSanitation = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Dead Rodent Removal & Odor Treatment' },
      data: {
        serviceLine: 'rodent',
        typedReport: {
          type: 'rodent_sanitation',
          findings: [
            { fieldKey: 'sanitation_work_completed', customerValueParts: ['Rodent not found after search', 'Odor treated where strongest'] },
          ],
        },
      },
    });
    expect(notFoundSanitation.subtype).toBe('sanitation');
    expect(notFoundSanitation.title).toBe('Search & Odor-Control Review');
    expect(notFoundSanitation.subtitle).toMatch(/without locating remains/i);
    expect(notFoundSanitation.subtitle).not.toMatch(/cleanup|disinfection|containment/i);
    expect(notFoundSanitation.scopeNote).toMatch(/14 days/i);

    // 2. Partial setup uses verified visit count (checked), not full network total
    const partialSetup = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Trapping Setup' },
      data: {
        serviceLine: 'rodent',
        typedReport: { type: 'rodent_trapping', findings: [] },
        stationMap: {
          available: true,
          program: 'trapping',
          initialSetup: true,
          setupCountVerified: true,
          summary: { total: 4, checked: 2, activity: 0 },
        },
      },
    });
    expect(partialSetup.summaryLine).toBe('2 traps placed this visit');

    // 3. Bed bug Inspection / monitoring only never claims treatment applied or coverage
    const inspBedBug = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Whole-Home Bed Bug Elimination' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'bed_bug',
          findings: [{ fieldKey: 'treatment_method', customerValueParts: ['Inspection / monitoring only'] }],
        },
      },
    });
    expect(inspBedBug.inspectionOnly).toBe(true);
    expect(inspBedBug.guaranteeBadge).toBeNull();
    expect(inspBedBug.stages[0].summary).not.toMatch(/applied/i);

    // 4. Flea inspection-only vs treatment without IGR vs treatment with Growth regulator
    const inspFlea = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Flea Service' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'flea',
          findings: [{ fieldKey: 'treatment_completed', customerValueParts: ['Inspection only'] }],
        },
      },
    });
    expect(inspFlea.inspectionOnly).toBe(true);
    expect(inspFlea.stages[0].title).toBe('Inspection & Assessment');

    const nonIgrFlea = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Flea Service' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'flea',
          findings: [{ fieldKey: 'treatment_completed', customerValueParts: ['Exterior flea treatment'] }],
        },
      },
    });
    expect(nonIgrFlea.inspectionOnly).toBe(false);
    expect(nonIgrFlea.stages[0].title).toBe('Flea Control Application');
    expect(JSON.stringify(nonIgrFlea)).not.toMatch(/\bIGR\b|growth regulator/i);

    const igrFlea = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Flea Service' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'flea',
          findings: [{ fieldKey: 'treatment_completed', customerValueParts: ['Exterior flea treatment', 'Growth regulator'] }],
        },
      },
    });
    expect(igrFlea.stages[0].title).toBe('Adult Knockdown & IGR');

    // 5. GET /reports/:token/data loads current property calibration from misting_calibrations
    buildReportV1Data.mockResolvedValue({
      reportVersion: 'service_report_v1',
      serviceLine: 'mosquito',
      serviceType: 'Waves Mister Monthly Service',
      applications: [],
    });
    db.mockImplementation((table) => {
      if (table === 'service_records') {
        return makeChain({
          first: jest.fn().mockResolvedValue({
            id: 'sr-mister-1',
            customer_id: 'cust-m-1',
            property_id: 'prop-m-1',
            service_key: 'mosquito_misting_service',
            service_type: 'Waves Mister Monthly Service',
            report_template_version: 'service_report_v1',
          }),
        });
      }
      if (String(table).startsWith('misting_calibrations')) {
        return makeChain({
          then(resolve) {
            return Promise.resolve([{
              id: 'cal-1',
              customer_id: 'cust-m-1',
              property_id: 'prop-m-1',
              installed_address_line1: '742 Sarasota Bay Rd',
              home_line1: '742 Sarasota Bay Rd',
              tank_gallons: 55,
              nozzle_count: 24,
              mist_times: ['06:30', '20:00'],
              concentrate_fl_oz_per_tank: 64,
            }]).then(resolve);
          },
        });
      }
      return makeChain();
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/reports/${VALID_TOKEN}/data`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.specialtyVisualV2).toMatchObject({
        family: 'waves_mister',
        tankLevelPct: null,
        tankGallons: 55,
        tankStatusLabel: '55-Gallon Calibrated Tank',
        nozzleCount: 24,
        scheduleLabels: ['6:30 AM', '8:00 PM'],
      });
    });
  });

  test('Phase 4B covers remaining specialty services + lawn add-ons, honors FL Rule 5E-14.151 honey bee referral, and preserves V2/WDO exclusions', () => {
    // 1. tick_control (commercial-safe + inspection-only gate)
    const tickCommercial = buildSpecialtyVisualV2({
      mode: 'live',
      commercialPartner: { enabled: true },
      service: { service_key: 'tick_control', service_type: 'Commercial Tick Control' },
      data: {
        serviceLine: 'pest',
        typedReport: {
          type: 'tick_control',
          findings: [
            { fieldKey: 'areas_treated', customerValueParts: ['Shaded perimeter mulch', 'Fence edge'] },
            { fieldKey: 'customer_prep', customerValueParts: ['Keep pets away until dry'] },
          ],
        },
      },
    });
    expect(tickCommercial.family).toBe('tick_control');
    expect(JSON.stringify(tickCommercial)).not.toMatch(/\bpets?\b|\bhome\b/i);

    const tickInspectionOnly = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'tick_control', service_type: 'Tick Control' },
      data: {
        serviceLine: 'pest',
        applications: [],
        typedReport: {
          type: 'tick_control',
          findings: [{ fieldKey: 'treatment_completed', customerValueParts: ['Inspection only'] }],
        },
      },
    });
    expect(tickInspectionOnly.inspectionOnly).toBe(true);

    // 2. stinging_insects — FL Rule 5E-14.151 honey bee referral vs comb-out vs wasp/yellowjacket
    const honeyBeeReferral = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'bee_wasp_removal', service_type: 'Honey Bee Swarm / Hive Evaluation' },
      data: { serviceLine: 'pest', applications: [] },
    });
    expect(honeyBeeReferral).toMatchObject({
      family: 'stinging_insects',
      subtype: 'honey_bee_referral',
      inspectionOnly: true,
    });
    expect(honeyBeeReferral.subtitle).toMatch(/fdacs\.gov/i);
    expect(customerCopyViolations(honeyBeeReferral.subtitle)).toEqual([]);

    const honeyBeeEligibleV1 = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'bee_wasp_removal', service_type: 'Honey Bee Eave Colony Control' },
      data: { serviceLine: 'pest', applications: [{ id: 'app-hb', product: { name: 'Delta Dust' } }] },
    });
    expect(honeyBeeEligibleV1).toMatchObject({
      family: 'stinging_insects',
      subtype: 'honey_bee_treatment',
      inspectionOnly: false,
    });
    expect(honeyBeeEligibleV1.followupWindow).toMatch(/48 h\+.*comb removal/i);

    const tickUntypedInsp = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Tick Yard Inspection' },
      data: { serviceLine: 'pest', applications: [] },
    });
    expect(tickUntypedInsp).toMatchObject({ family: 'tick_control', inspectionOnly: true });

    const tickProtocolNoWork = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'tick_control', service_type: 'Tick Control' },
      data: {
        serviceLine: 'pest',
        applications: [],
        treatmentPerformed: false,
        protocol: { actions: ['Inspection only'] },
      },
    });
    expect(tickProtocolNoWork.inspectionOnly).toBe(true);
    expect(tickProtocolNoWork.subtitle).not.toMatch(/applied/i);

    const genericTitleHoneyBee = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'bee_wasp_removal', service_type: 'Bee & Wasp Nest Removal' },
      data: {
        serviceLine: 'pest',
        applications: [],
        treatmentPerformed: false,
        protocol: {
          actions: ['Inspection and identification only'],
          structuredObservations: ['Honey bee', 'Honey bee swarm'],
        },
      },
    });
    expect(genericTitleHoneyBee).toMatchObject({
      family: 'stinging_insects',
      subtype: 'honey_bee_referral',
      inspectionOnly: true,
    });
    expect(genericTitleHoneyBee.subtitle).toMatch(/fdacs\.gov/i);

    const fireAntContactOnly = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'area_addon_fire_ant_yard', service_type: 'Fire Ant Yard Control' },
      data: {
        serviceLine: 'pest',
        treatmentPerformed: true,
        protocol: { actions: ['Broadcast contact treatment'] },
      },
    });
    expect(fireAntContactOnly.subtype).toBe('contact_or_mound');
    expect(JSON.stringify(fireAntContactOnly)).not.toMatch(/\bbait\b|granules/i);

    const fireAntBait = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'area_addon_fire_ant_yard', service_type: 'Fire Ant Yard Control' },
      data: {
        serviceLine: 'pest',
        treatmentPerformed: true,
        protocol: { actions: ['Broadcast bait application'] },
      },
    });
    expect(fireAntBait.subtype).toBe('bait_application');
    expect(fireAntBait.checklist.join(' ')).toMatch(/bait/i);

    const baitSetupExcluded = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Termite Treatment' },
      data: {
        serviceLine: 'termite',
        typedReport: {
          type: 'termite_treatment',
          findings: [{ fieldKey: 'treatment_method', customerValueParts: ['Bait station setup'] }],
        },
      },
    });
    expect(baitSetupExcluded).toBeNull();

    const waspControl = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'bee_wasp_removal', service_type: 'Yellowjacket Void Removal' },
      data: { serviceLine: 'pest', applications: [{ id: 'app-1', product: { name: 'Delta Dust' } }] },
    });
    expect(waspControl).toMatchObject({
      family: 'stinging_insects',
      subtype: 'wasp_hornet_yellowjacket',
      inspectionOnly: false,
    });

    // 3. fire_ants
    const fireAnts = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_key: 'area_addon_fire_ant_yard', service_type: 'Fire Ant Yard Broadcast' },
      data: { serviceLine: 'pest' },
    });
    expect(fireAnts.family).toBe('fire_ants');
    expect(fireAnts.checklist.length).toBeGreaterThan(0);

    // 4. palm_injection (real counts vs inspection-only evaluation)
    const palmActive = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Palm Injection - Lethal Bronzing Prevention' },
      data: {
        serviceLine: 'palm',
        typedReport: {
          type: 'palm_injection',
          findings: [
            { fieldKey: 'palm_species', customerValueParts: ['Sabal palm'] },
            { fieldKey: 'palms_serviced', customerValueParts: ['6'] },
            { fieldKey: 'palm_condition', customerValueParts: ['Good'] },
            { fieldKey: 'work_completed', customerValueParts: ['Palm injection completed'] },
          ],
        },
      },
    });
    expect(palmActive).toMatchObject({
      family: 'palm_injection',
      inspectionOnly: false,
      palmsServiced: 6,
      speciesLabel: 'Sabal palm',
      palmCondition: 'Good',
    });

    const palmInspection = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Palm Injection Assessment' },
      data: {
        serviceLine: 'palm',
        applications: [],
        typedReport: {
          type: 'palm_injection',
          findings: [{ fieldKey: 'work_completed', customerValueParts: ['Canopy / crown inspection'] }],
        },
      },
    });
    expect(palmInspection.inspectionOnly).toBe(true);

    // 5. termite_liquid_foam (emits on liquid / foam / trenching; Bora-Care uses dedicated boraCareSummary; blocked when termiteReportV2 primary exists)
    const termiteFoam = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Termite Foam Injection' },
      data: {
        serviceLine: 'termite',
        typedReport: {
          type: 'termite_treatment',
          findings: [
            { fieldKey: 'target_termite', customerValueParts: ['Drywood termites'] },
            { fieldKey: 'treatment_method', customerValueParts: ['Foam void injection'] },
            { fieldKey: 'areas_treated', customerValueParts: ['Window frame void'] },
          ],
        },
      },
    });
    expect(termiteFoam).toMatchObject({ family: 'termite_liquid_foam', subtype: 'foam_borate', inspectionOnly: false });

    const boraCareSuppressed = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Bora-Care Wood Treatment' },
      data: { serviceLine: 'termite', treatmentPerformed: true },
    });
    expect(boraCareSuppressed).toBeNull();

    const termiteBlockedByV2 = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Termite Treatment' },
      data: {
        serviceLine: 'termite',
        termiteReportV2: { enabled: true },
        typedReport: { type: 'termite_treatment', findings: [] },
      },
    });
    expect(termiteBlockedByV2).toBeNull();

    // 6. non_wdo_inspection (pest_inspection & rodent_inspection allowed; WDO & Pre-Slab blocked)
    const rodentInsp = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Rodent Inspection' },
      data: {
        serviceLine: 'rodent',
        typedReport: {
          type: 'rodent_inspection',
          findings: [{ fieldKey: 'areas_inspected', customerValueParts: ['Attic interior', 'Garage'] }],
        },
      },
    });
    expect(rodentInsp).toMatchObject({ family: 'non_wdo_inspection', inspectionOnly: true });

    const wdoBlocked = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'WDO Inspection' },
      data: { serviceLine: 'termite', typedReport: { type: 'wdo_inspection', findings: [] } },
    });
    expect(wdoBlocked).toBeNull();

    // 7. one_time_and_event (mosquito_event allowed, blocked when mosquitoReportV2 primary exists)
    const mosqEvent = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Mosquito Event Spray' },
      data: {
        serviceLine: 'mosquito',
        typedReport: {
          type: 'mosquito_event',
          findings: [
            { fieldKey: 'treatment_zones', customerValueParts: ['Lanai exterior', 'Pool cage perimeter'] },
            { fieldKey: 'sensitive_areas_avoided', customerValueParts: ['Avoided'] },
          ],
        },
      },
    });
    expect(mosqEvent).toMatchObject({ family: 'one_time_and_event', subtype: 'mosquito_event', inspectionOnly: false });

    // 8. lawn_specialty_addons (aeration allowed standalone, blocked when reportV2 exists)
    const aerationAddon = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Core Aeration & Topdressing' },
      data: { serviceLine: 'lawn' },
    });
    expect(aerationAddon).toMatchObject({ family: 'lawn_specialty_addons', subtype: 'aeration_topdress' });

    const blockedByLawnV2 = buildSpecialtyVisualV2({
      mode: 'live',
      service: { service_type: 'Core Aeration & Topdressing' },
      data: { serviceLine: 'lawn', reportV2: { enabled: true } },
    });
    expect(blockedByLawnV2).toBeNull();

    // Verify all Phase 4B outputs pass customerCopyViolations cleanly
    for (const sample of [tickCommercial, honeyBeeReferral, waspControl, fireAnts, palmActive, termiteFoam, rodentInsp, mosqEvent, aerationAddon]) {
      const texts = [
        sample.eyebrow, sample.title, sample.subtitle, sample.scopeNote, sample.followupWindow,
        ...(sample.checklist || []), ...(sample.defaultGuidance || []),
      ].filter(Boolean);
      for (const line of texts) {
        expect(customerCopyViolations(line)).toEqual([]);
      }
    }
  });
});
