const {
  buildTechCareCard,
  buildProtectionStreak,
  buildFourteenDayTimeline,
  resolveLivingVisualsMeta,
} = require('../services/service-report/living-visuals-meta');
const { validateCustomerCopy } = require('../services/service-report/customer-copy-forbidden');
const { stripFixedReentryTiming, REENTRY_SAFE_COPY } = require('../services/social-media');
const { buildPestReportV2 } = require('../services/service-report/pest-report-v2');
const { buildMosquitoReportV2 } = require('../services/service-report/mosquito-report-v2');
const { attachTermiteReportV2 } = require('../services/service-report/termite-report-v2');
const { attachCockroachReportV2 } = require('../services/service-report/cockroach-report-v2');

describe('living-visuals-meta — buildTechCareCard', () => {
  it('populates technician attribution and gates photoUrl on techVisitCard', () => {
    const darkPhoto = buildTechCareCard({
      technician: { name: 'Adam S.', photoUrl: 'https://cdn.example.com/adam.jpg' },
      applicatorFdacsId: 'JE123456',
      waveGuardTier: 'Gold',
      techVisitCard: false,
    });
    expect(darkPhoto).toEqual({
      name: 'Adam S.',
      photoUrl: null,
      verifiedLine: 'FDACS Applicator Verified',
      memberBadge: 'WaveGuard Gold Member',
    });

    const withPhoto = buildTechCareCard({
      technician: { name: 'Adam S.', photoUrl: 'https://cdn.example.com/adam.jpg' },
      applicatorFdacsId: null,
      waveGuardTier: 'One-Time',
      techVisitCard: true,
    });
    expect(withPhoto).toEqual({
      name: 'Adam S.',
      photoUrl: 'https://cdn.example.com/adam.jpg',
      verifiedLine: null,
      memberBadge: null,
    });
  });

  it('returns null for blank or generic placeholder technician labels', () => {
    expect(buildTechCareCard({ technician: { name: 'Your Waves technician' } })).toBeNull();
    expect(buildTechCareCard({ technician: { name: 'Waves Team' } })).toBeNull();
    expect(buildTechCareCard({ technician: { name: '   ' } })).toBeNull();
    expect(buildTechCareCard({})).toBeNull();
  });
});

describe('living-visuals-meta — buildProtectionStreak (#7028 completed-only & dedupe)', () => {
  it('returns null for 0 or 1 completed visit', () => {
    expect(buildProtectionStreak([])).toBeNull();
    expect(buildProtectionStreak([
      { id: 1, status: 'completed', scheduled_service_id: 100, service_date: '2026-11-29' },
    ])).toBeNull();
  });

  it('deduplicates sibling records per appointment/visit, excludes non-performed/future/incomplete rows, and formats span', () => {
    const streak = buildProtectionStreak([
      // Two sibling rows for one scheduled appointment -> counts as 1 visit
      { id: 1, status: 'completed', scheduled_service_id: 10, visit_id: null, service_date: '2026-03-15' },
      { id: 2, status: null, scheduled_service_id: 10, visit_id: null, service_date: '2026-03-15' },
      // Two grouped bookings sharing one visit_id -> counts as 1 visit
      { id: 3, status: 'completed', scheduled_service_id: 11, visit_id: 500, service_date: '2026-06-15' },
      { id: 4, status: 'completed', scheduled_service_id: 12, visit_id: 500, service_date: '2026-06-15' },
      // Third distinct visit
      { id: 5, status: 'completed', scheduled_service_id: 13, visit_id: 501, service_date: '2026-11-29' },
      // Excluded: incomplete status
      { id: 6, status: 'in_progress', scheduled_service_id: 14, service_date: '2026-08-01' },
      // Excluded: internal_only suppressed artifact
      { id: 7, status: 'completed', scheduled_service_id: 15, service_date: '2026-09-01', structured_notes: JSON.stringify({ typedReportDelivery: 'internal_only' }) },
      // Excluded: non-performed outcome
      { id: 8, status: 'completed', scheduled_service_id: 16, service_date: '2026-10-01', structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }) },
      // Excluded: after asOfDate
      { id: 9, status: 'completed', scheduled_service_id: 17, service_date: '2026-12-15' },
    ], { asOfDate: '2026-11-29' });

    expect(streak).toEqual({
      completedVisits: 3,
      monthsSpan: 8,
      label: '3 visits · 8 months cared for by Waves',
    });
    expect(validateCustomerCopy(streak.label)).toBe(true);
  });

  it('omits months suffix when span is under 2 months', () => {
    const streak = buildProtectionStreak([
      { id: 1, status: 'completed', scheduled_service_id: 10, service_date: '2026-11-05' },
      { id: 2, status: 'completed', scheduled_service_id: 11, service_date: '2026-11-28' },
    ], { asOfDate: '2026-11-28' });

    expect(streak).toEqual({
      completedVisits: 2,
      monthsSpan: 0,
      label: '2 visits cared for by Waves',
    });
  });
});

describe('living-visuals-meta — buildFourteenDayTimeline', () => {
  it('returns null when no application was logged or applicationMade is false', () => {
    expect(buildFourteenDayTimeline({ serviceLine: 'pest', applications: [] })).toBeNull();
    expect(buildFourteenDayTimeline({ serviceLine: 'pest', applications: [{ id: 1, method: 'perimeter_spray' }], applicationMade: false })).toBeNull();
    expect(buildFourteenDayTimeline({ serviceLine: 'pest', applications: [{ id: 1, method: 'station_check', product: { name: 'Rodent Bait Station' } }] })).toBeNull();
    expect(buildFourteenDayTimeline({ serviceLine: 'mosquito', applications: [{ id: 1, method: 'station_check' }] })).toBeNull();
    expect(buildFourteenDayTimeline({ serviceLine: 'termite', applications: [{ id: 1, method: 'perimeter_spray' }] })).toBeNull();
  });

  it('requires dry-down evidence before showing drying copy and adapts bait-only / granular-only visits', () => {
    const pestSpray = buildFourteenDayTimeline({
      serviceLine: 'pest',
      applications: [{ id: 1, method: 'perimeter_spray' }],
      waveGuardTier: 'Silver',
    });
    expect(pestSpray).toHaveLength(3);
    expect(pestSpray[0].label).toBe('Today (Dry)');
    expect(pestSpray[0].body).toMatch(/dry completely/i);
    expect(pestSpray[2].body).toContain('WaveGuard members receive free re-service');

    const pestBaitOnly = buildFourteenDayTimeline({
      serviceLine: 'pest',
      applications: [{ id: 1, method: 'bait_placement', product: { name: 'Advion Ant Gel' } }],
      waveGuardTier: null,
      reserviceEligible: false,
    });
    expect(pestBaitOnly).toHaveLength(3);
    expect(pestBaitOnly[0].label).toBe('Today');
    expect(pestBaitOnly[0].body).not.toMatch(/\bdry\b/i);
    expect(pestBaitOnly[0].body).toMatch(/bait placements undisturbed/i);
    expect(pestBaitOnly[2].body).not.toContain('free re-service');

    const pestGranularOnly = buildFourteenDayTimeline({
      serviceLine: 'pest',
      applications: [{ id: 1, method: 'granular_broadcast', product: { name: 'Bifen LP Granules' } }],
    });
    expect(pestGranularOnly[0].label).toBe('Today');
    expect(pestGranularOnly[0].body).not.toMatch(/\bdry\b/i);
    expect(pestGranularOnly[0].body).not.toMatch(/\bbait\b/i);

    const mosquitoSpray = buildFourteenDayTimeline({
      serviceLine: 'mosquito',
      applications: [{ id: 1, method: 'fog_ulv' }],
    });
    expect(mosquitoSpray).toHaveLength(3);
    expect(mosquitoSpray[0].label).toBe('Today (Dry)');
    expect(mosquitoSpray[0].body).toMatch(/dry completely/i);

    const mosquitoGranular = buildFourteenDayTimeline({
      serviceLine: 'mosquito',
      applications: [{ id: 1, method: 'granular_broadcast' }],
    });
    expect(mosquitoGranular).toHaveLength(3);
    expect(mosquitoGranular[0].label).toBe('Today');
    expect(mosquitoGranular[0].body).not.toMatch(/\bdry\b/i);

    for (const stage of [...pestSpray, ...pestBaitOnly, ...pestGranularOnly, ...mosquitoSpray, ...mosquitoGranular]) {
      expect(validateCustomerCopy(stage.label)).toBe(true);
      expect(validateCustomerCopy(stage.heading)).toBe(true);
      expect(validateCustomerCopy(stage.body)).toBe(true);
      expect(stripFixedReentryTiming(stage.body, REENTRY_SAFE_COPY).changed).toBe(false);
    }
  });
});

describe('living-visuals-meta — wiring into Core V2 report builders', () => {
  const prevTermite = process.env.TERMITE_REPORT_V2;
  const prevCockroach = process.env.COCKROACH_REPORT_V2;
  const prevPest = process.env.PEST_REPORT_V2;

  afterEach(() => {
    process.env.TERMITE_REPORT_V2 = prevTermite;
    process.env.COCKROACH_REPORT_V2 = prevCockroach;
    process.env.PEST_REPORT_V2 = prevPest;
  });

  it('attaches metadata onto Pest V2 and Mosquito V2 and omits keys when absent', () => {
    const premium = {
      propertyDefenseStatus: {
        overallLabel: 'strong',
        summary: 'Perimeter barrier refreshed.',
        items: [{ key: 'front', label: 'Front entry', status: 'active', detail: 'Treated today.' }],
      },
      primaryMove: { title: 'Keep mulch pulled back', reason: 'Reduces harborage.' },
    };
    const techCareCard = buildTechCareCard({ technician: { name: 'Adam S.' }, applicatorFdacsId: 'JE1' });
    const protectionStreak = { completedVisits: 4, monthsSpan: 12, label: '4 visits · 12 months cared for by Waves' };
    const timeline = buildFourteenDayTimeline({ serviceLine: 'pest', applications: [{ id: 1, method: 'perimeter_spray' }] });

    const pestOut = buildPestReportV2({
      premiumExperience: premium,
      techCareCard,
      protectionStreak,
      fourteenDayTimeline: timeline,
    });
    expect(pestOut.techCareCard).toEqual(techCareCard);
    expect(pestOut.protectionStreak).toEqual(protectionStreak);
    expect(pestOut.fourteenDayTimeline).toEqual(timeline);

    const barePest = buildPestReportV2({ premiumExperience: premium });
    expect(barePest).not.toHaveProperty('techCareCard');
    expect(barePest).not.toHaveProperty('protectionStreak');
    expect(barePest).not.toHaveProperty('fourteenDayTimeline');

    const mosqTimeline = buildFourteenDayTimeline({ serviceLine: 'mosquito', applications: [{ id: 1, method: 'fog_ulv' }] });
    const mosqOut = buildMosquitoReportV2({
      premiumExperience: premium,
      applications: [{ method: 'fog_ulv', product: { name: 'Demand CS' } }],
      techCareCard,
      protectionStreak,
      fourteenDayTimeline: mosqTimeline,
    });
    expect(mosqOut.techCareCard).toEqual(techCareCard);
    expect(mosqOut.protectionStreak).toEqual(protectionStreak);
    expect(mosqOut.fourteenDayTimeline).toEqual(mosqTimeline);

    // Mosquito visit with no logged treatment must not carry a treatment timeline.
    const mosqUntreated = buildMosquitoReportV2({
      premiumExperience: premium,
      applications: [],
      findings: [{ title: 'Standing water', severity: 'medium' }],
      fourteenDayTimeline: mosqTimeline,
    });
    expect(mosqUntreated).not.toHaveProperty('fourteenDayTimeline');
  });

  it('attaches techCareCard + protectionStreak in attachTermiteReportV2 and techCareCard in attachCockroachReportV2', () => {
    process.env.TERMITE_REPORT_V2 = 'true';
    process.env.COCKROACH_REPORT_V2 = 'true';

    const termiteData = {
      technician: { name: 'Adam S.', photoUrl: 'https://cdn.example.com/adam.jpg' },
      applicatorFdacsId: 'JE123456',
      waveGuardTier: 'Platinum',
      techVisitCard: true,
      termiteBaitStage: 'monitoring',
      typedReport: { type: 'termite_bait_station', visitSequence: 3, todaysResult: { nextStep: 'Re-check next quarter.' } },
    };
    const termiteService = {
      service_data: JSON.stringify({
        typedReportSnapshot: {
          type: 'termite_bait_station',
          values: { stations_checked: 12, total_stations: 12, termite_activity: 'None observed' },
        },
      }),
    };
    const streak = { completedVisits: 5, monthsSpan: 15, label: '5 visits · 15 months cared for by Waves' };
    const termiteCard = buildTechCareCard({
      technician: termiteData.technician,
      applicatorFdacsId: termiteData.applicatorFdacsId,
      waveGuardTier: termiteData.waveGuardTier,
      techVisitCard: termiteData.techVisitCard,
    });
    attachTermiteReportV2(termiteData, termiteService, { techCareCard: termiteCard, protectionStreak: streak });
    expect(termiteData.termiteReportV2.techCareCard).toEqual({
      name: 'Adam S.',
      photoUrl: 'https://cdn.example.com/adam.jpg',
      verifiedLine: 'FDACS Applicator Verified',
      memberBadge: 'WaveGuard Platinum Member',
    });
    expect(termiteData.termiteReportV2.protectionStreak).toEqual(streak);

    // Without live options (e.g. pdf-queue.js), Termite V2 omits living visuals cleanly.
    const termitePdfData = { ...termiteData };
    delete termitePdfData.termiteReportV2;
    attachTermiteReportV2(termitePdfData, termiteService);
    expect(termitePdfData.termiteReportV2).not.toHaveProperty('techCareCard');
    expect(termitePdfData.termiteReportV2).not.toHaveProperty('protectionStreak');

    const roachData = {
      technician: { name: 'Adam S.', photoUrl: 'https://cdn.example.com/adam.jpg' },
      applicatorFdacsId: 'JE123456',
      waveGuardTier: null,
      techVisitCard: false,
      typedReport: { type: 'cockroach', visitSequence: 2, todaysResult: { body: 'Follow-up complete.' } },
    };
    const roachService = {
      service_data: JSON.stringify({
        typedReportSnapshot: {
          type: 'cockroach',
          values: { species: 'German', activity_level: 'Light', work_completed: ['Gel bait applied'] },
        },
      }),
    };
    const roachCard = buildTechCareCard({
      technician: roachData.technician,
      applicatorFdacsId: roachData.applicatorFdacsId,
      waveGuardTier: roachData.waveGuardTier,
      techVisitCard: roachData.techVisitCard,
    });
    attachCockroachReportV2(roachData, roachService, { techCareCard: roachCard });
    expect(roachData.cockroachReportV2.techCareCard).toEqual({
      name: 'Adam S.',
      photoUrl: null,
      verifiedLine: 'FDACS Applicator Verified',
      memberBadge: null,
    });
  });

  it('resolveLivingVisualsMeta skips non-live modes and lines that do not render protectionStreak', async () => {
    process.env.PEST_REPORT_V2 = 'true';
    process.env.TERMITE_REPORT_V2 = 'true';
    const knexMock = jest.fn();

    const pdfMeta = await resolveLivingVisualsMeta({
      data: {
        serviceLine: 'pest',
        technician: { name: 'Adam S.' },
        applications: [{ id: 1, method: 'perimeter_spray' }],
      },
      service: { customer_id: 9, service_date: '2026-11-29' },
      dynamicContext: { premiumExperience: {} },
      mode: 'pdf',
      preview: false,
      knex: knexMock,
    });
    expect(knexMock).not.toHaveBeenCalled();
    expect(pdfMeta).toEqual({ techCareCard: null, protectionStreak: null, fourteenDayTimeline: null });

    const lawnMeta = await resolveLivingVisualsMeta({
      data: {
        serviceLine: 'lawn',
        technician: { name: 'Adam S.' },
        applications: [{ id: 1, method: 'perimeter_spray' }],
      },
      service: { customer_id: 9, service_date: '2026-11-29' },
      dynamicContext: {},
      mode: 'live',
      preview: false,
      knex: knexMock,
    });
    expect(knexMock).not.toHaveBeenCalled();
    expect(lawnMeta.protectionStreak).toBeNull();
    expect(lawnMeta.fourteenDayTimeline).toBeNull();
    expect(lawnMeta.techCareCard?.name).toBe('Adam S.');
  });
});
