/**
 * Typed specialty report rendering — report-data integration of the
 * persisted typedReportSnapshot, driven by the golden fixtures in
 * docs/design/specialty-report-fixtures (the readability layer from the
 * product contract, PR 0).
 */

const fs = require('fs');
const path = require('path');
const { buildReportV1Data } = require('../services/service-report/report-data');
const { buildTypedReportSnapshot, findBannedCustomerCopy } = require('../services/service-report/activity-indicators');
const { answerServiceReportQuestion } = require('../services/service-report/report-assistant');
const { attachTermiteReportV2 } = require('../services/service-report/termite-report-v2');
const { DECLINED_VISIT_COPY } = require('../services/visit-outcomes');

const FIXTURE_DIR = path.join(__dirname, '..', '..', 'docs', 'design', 'specialty-report-fixtures');
const BANNED_CUSTOMER_WORDS = [
  'clear', 'cleared', 'gone', 'eliminated', 'no infestation', 'guaranteed', 'resolved',
];

function loadFixtures() {
  return fs.readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8')));
}

function stubKnex(fixtures = {}) {
  const knex = (table) => {
    const rows = fixtures[table] || [];
    const query = {
      where: () => query,
      whereIn: () => query,
      orderBy: () => query,
      modify: () => query,
      limit: () => query,
      select: () => Promise.resolve(rows),
      first: () => Promise.resolve(rows[0] || null),
      catch: () => Promise.resolve(rows),
      then: (resolve) => Promise.resolve(rows).then(resolve),
    };
    return query;
  };
  return knex;
}

function serviceRowForSnapshot(snapshot, overrides = {}) {
  return {
    id: 'service-typed-1',
    customer_id: 'customer-1',
    service_line: 'pest',
    service_type: snapshot.serviceLabel || snapshot.typeLabel,
    service_date: '2026-06-11',
    first_name: 'Pat',
    last_name: 'Customer',
    areas_serviced: '[]',
    structured_notes: '{}',
    service_data: JSON.stringify({ typedReportSnapshot: snapshot }),
    pressure_index: null,
    ...overrides,
  };
}

describe('typed specialty report data (golden fixtures)', () => {
  const fixtures = loadFixtures();

  test('golden fixture set is present', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
  });

  for (const fixture of fixtures) {
    const snapshot = fixture.typedReportSnapshot;
    const expected = fixture.expected || {};

    test(`${fixture.fixture}: renders snapshot, suppresses Pest Pressure`, async () => {
      const data = await buildReportV1Data(
        serviceRowForSnapshot(snapshot),
        'token-typed',
        stubKnex(),
        { pestPressureConfig: { enabled: true, showOnCustomerReport: true, enabledServiceLines: [] } }
      );

      // Pest Pressure never renders for typed reports — even with the
      // engine fully enabled for the 'pest' line.
      expect(data.pestPressure).toBeNull();
      expect(data.pressureIndex).toBeNull();
      expect(data.metrics.find((m) => m.key === 'pressure_index')).toBeUndefined();

      // The customer artifact renders from the persisted snapshot.
      expect(data.typedReport).toBeTruthy();
      expect(data.typedReport.todaysResult).toEqual(snapshot.todaysResult);
      expect(data.typedReport.reportTypeLabel).toBe(snapshot.reportTypeLabel);
      expect(data.typedReport.findings.length).toBe(snapshot.findings.length);

      // Banned words never appear in headline/body copy.
      const copy = JSON.stringify(data.typedReport.todaysResult).toLowerCase();
      for (const word of BANNED_CUSTOMER_WORDS) {
        expect(copy.includes(word)).toBe(false);
      }

      // No cross-visit history in the stub → never a timeline (a one-visit
      // timeline is noise; one-shot types have no history at all).
      expect(data.typedVisitTimeline).toBeNull();

      if (snapshot.activity) {
        expect(data.activity).toMatchObject({
          indicatorKey: snapshot.activity.indicatorKey,
          score: snapshot.activity.score,
        });
        // Gauge metric replaces pressure in the band.
        expect(data.metrics.find((m) => m.key === 'activity_score')).toMatchObject({
          label: snapshot.activity.label,
          value: snapshot.activity.score,
        });
        // First visit never claims a trend.
        if ((snapshot.visitSequence || 1) === 1) {
          expect(data.activity.trend).toBeNull();
        }
      } else {
        expect(data.activity).toBeNull();
        expect(data.metrics.find((m) => m.key === 'activity_score')).toBeUndefined();
      }

      if (expected.reportTitleContains) {
        expect(data.typedReport.reportTypeLabel).toContain(expected.reportTitleContains);
      }
      if (expected.trendClaimed === true) {
        expect(data.typedReport.isProgressVisit).toBe(true);
        expect(snapshot.activity.trendWord).toBeTruthy();
      }
      if (expected.zeroStateRendersPositively || expected.zeroScoreRendersPositively) {
        const zeroItem = data.typedReport.findings.find(
          (f) => /no active signs/i.test(String(f.customerValueLabel))
        );
        expect(zeroItem).toBeTruthy();
      }
    });
  }

  test('activity history hydrates from service_activity_scores and marks the current visit', async () => {
    const snapshot = fixtures.find((f) => f.fixture === 'cockroach_followup_improving').typedReportSnapshot;
    const data = await buildReportV1Data(
      serviceRowForSnapshot(snapshot),
      'token-history',
      stubKnex({
        service_activity_scores: [
          { service_record_id: 'service-typed-1', service_date: '2026-06-11', score: 1 },
          { service_record_id: 'service-prior', service_date: '2026-05-28', score: 3 },
        ],
      })
    );
    expect(data.activity.history).toHaveLength(2);
    expect(data.activity.history[data.activity.history.length - 1]).toMatchObject({
      serviceRecordId: 'service-typed-1',
      isCurrent: true,
      score: 1,
    });
    expect(data.activity.isBaseline).toBe(false);
    expect(data.activity.levelWord).toBe('Very low activity');
  });

  test('typed visit timeline hydrates prior headlines and marks the current visit', async () => {
    const snapshot = fixtures.find((f) => f.fixture === 'cockroach_followup_improving').typedReportSnapshot;
    const priorSnapshot = (headline) => JSON.stringify({
      typedReportSnapshot: {
        activity: { indicatorKey: snapshot.activity.indicatorKey },
        todaysResult: { headline },
      },
    });
    const data = await buildReportV1Data(
      serviceRowForSnapshot(snapshot),
      'token-timeline',
      stubKnex({
        service_activity_scores: [
          { service_record_id: 'service-typed-1', service_date: '2026-06-11', score: 1 },
          { service_record_id: 'service-prior-2', service_date: '2026-05-28', score: 3 },
          { service_record_id: 'service-prior-1', service_date: '2026-05-14', score: 4 },
        ],
        service_records: [
          { id: 'service-prior-1', service_data: priorSnapshot('Initial treatment completed.'), structured_notes: '{"typedReportDelivery":"auto_send"}' },
          { id: 'service-prior-2', service_data: priorSnapshot('Activity is trending down.'), structured_notes: '{}' },
        ],
      })
    );
    expect(data.typedVisitTimeline).toMatchObject({
      indicatorKey: snapshot.activity.indicatorKey,
      label: snapshot.activity.label,
    });
    expect(data.typedVisitTimeline.visits).toEqual([
      expect.objectContaining({
        serviceRecordId: 'service-prior-1',
        serviceDate: '2026-05-14',
        headline: 'Initial treatment completed.',
        isCurrent: false,
      }),
      expect.objectContaining({
        serviceRecordId: 'service-prior-2',
        serviceDate: '2026-05-28',
        headline: 'Activity is trending down.',
        isCurrent: false,
      }),
      expect.objectContaining({
        serviceRecordId: 'service-typed-1',
        serviceDate: '2026-06-11',
        headline: snapshot.todaysResult.headline,
        isCurrent: true,
      }),
    ]);
  });

  test('suppressed prior report never leaks its headline (level-word fallback)', async () => {
    const snapshot = fixtures.find((f) => f.fixture === 'cockroach_followup_improving').typedReportSnapshot;
    const data = await buildReportV1Data(
      serviceRowForSnapshot(snapshot),
      'token-timeline-suppressed',
      stubKnex({
        service_activity_scores: [
          { service_record_id: 'service-typed-1', service_date: '2026-06-11', score: 1 },
          { service_record_id: 'service-prior-hidden', service_date: '2026-05-28', score: 3 },
        ],
        service_records: [
          {
            id: 'service-prior-hidden',
            service_data: JSON.stringify({
              typedReportSnapshot: {
                activity: { indicatorKey: snapshot.activity.indicatorKey },
                todaysResult: { headline: 'STAFF ONLY — never sent to the customer' },
              },
            }),
            structured_notes: '{"typedReportDelivery":"internal_only"}',
          },
        ],
      })
    );
    const prior = data.typedVisitTimeline.visits[0];
    expect(prior.headline).toBe(`${snapshot.activity.label}: ${prior.levelWord}`);
    expect(JSON.stringify(data.typedVisitTimeline)).not.toContain('STAFF ONLY');
  });

  test('prior companion visit resolves its headline from the matching companion snapshot', async () => {
    const snapshot = fixtures.find((f) => f.fixture === 'cockroach_followup_improving').typedReportSnapshot;
    const data = await buildReportV1Data(
      serviceRowForSnapshot(snapshot),
      'token-timeline-companion',
      stubKnex({
        service_activity_scores: [
          { service_record_id: 'service-typed-1', service_date: '2026-06-11', score: 1 },
          { service_record_id: 'service-prior-combined', service_date: '2026-05-28', score: 3 },
        ],
        service_records: [
          {
            // A combined visit: primary snapshot on a DIFFERENT indicator,
            // our indicator's content in a companion. The primary headline
            // must never be borrowed for this trend line, and a non-auto_send
            // companion must stay hidden.
            id: 'service-prior-combined',
            service_data: JSON.stringify({
              typedReportSnapshot: {
                activity: { indicatorKey: 'some_other_indicator' },
                todaysResult: { headline: 'Wrong service headline' },
              },
              companionReportSnapshots: [
                {
                  activity: { indicatorKey: snapshot.activity.indicatorKey },
                  todaysResult: { headline: 'Hidden companion headline' },
                  delivery: 'internal_only',
                },
                {
                  activity: { indicatorKey: snapshot.activity.indicatorKey },
                  todaysResult: { headline: 'Companion check completed.' },
                  delivery: 'auto_send',
                },
              ],
            }),
            structured_notes: '{}',
          },
        ],
      })
    );
    const prior = data.typedVisitTimeline.visits[0];
    expect(prior.headline).toBe('Companion check completed.');
  });

  test('prior visit without a stored snapshot falls back to the level word', async () => {
    const snapshot = fixtures.find((f) => f.fixture === 'cockroach_followup_improving').typedReportSnapshot;
    const data = await buildReportV1Data(
      serviceRowForSnapshot(snapshot),
      'token-timeline-fallback',
      stubKnex({
        service_activity_scores: [
          { service_record_id: 'service-typed-1', service_date: '2026-06-11', score: 1 },
          { service_record_id: 'service-prior-legacy', service_date: '2026-05-28', score: 3 },
        ],
        // service_records intentionally empty — legacy visit predates snapshots.
      })
    );
    const prior = data.typedVisitTimeline.visits[0];
    expect(prior.serviceRecordId).toBe('service-prior-legacy');
    expect(prior.headline).toBe(`${snapshot.activity.label}: ${prior.levelWord}`);
  });

  test('recurring pest report is untouched by the typed path (regression)', async () => {
    const data = await buildReportV1Data({
      id: 'service-recurring',
      customer_id: 'customer-1',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control Service',
      service_date: '2026-06-11',
      first_name: 'Van',
      last_name: 'Lee',
      areas_serviced: JSON.stringify(['Perimeter']),
      structured_notes: '{}',
      service_data: '{}',
      pressure_index: 2.5,
    }, 'token-recurring', stubKnex());

    expect(data.typedReport).toBeNull();
    expect(data.activity).toBeNull();
    // pressureIndex stays customer-visible when pestPressure view renders;
    // with the default config (none loaded in the stub) the view may be
    // null, but the typed path must not have been what nulled it.
    expect(data.metrics.find((m) => m.key === 'activity_score')).toBeUndefined();
  });
});

describe('a visit the customer declined', () => {
  const WORK_CLAIM = /(?<!not )\bcompleted (the|your|today)|service is complete|\bactivity (was|has|is)\b|no active signs/i;
  const VISITS = [
    ['rodent_trapping', 'rodent', { species: 'Unknown', trap_visit_type: 'Follow-up check' }, { indicatorKey: 'rodent_activity', label: 'Rodent Activity', score: 2 }],
    ['rodent_trapping', 'rodent', { species: 'Unknown', trap_visit_type: 'Follow-up check' }, { indicatorKey: 'rodent_activity', label: 'Rodent Activity', score: 0 }],
    ['rodent_bait_station', 'rodent', { total_stations: '4', stations_checked: '0', bait_consumption: 'None' }, { indicatorKey: 'rodent_activity', label: 'Bait Station Activity', score: 0 }],
    ['termite_bait_station', 'termite', { stations_checked: '0', termite_activity: 'None observed' }, null],
  ];
  const build = (projectType, line, values, activity, extra = {}) => {
    const snapshot = buildTypedReportSnapshot({ projectType, values, activity, serviceLabel: 'Fixture Service', ...extra });
    return buildReportV1Data(serviceRowForSnapshot(snapshot, {
      service_line: line,
      status: 'completed',
      completed_at: '2026-06-11T15:00:00Z',
      structured_notes: JSON.stringify({ visitOutcome: 'customer_declined', customerRecap: 'Today we stopped by, but service was not completed at the property.' }),
    }), 'token-typed', stubKnex());
  };

  test.each(VISITS)('%s: the result and the timeline say the service was not completed', async (projectType, line, values, activity) => {
    const data = await build(projectType, line, values, activity);
    expect(data.visitOutcome).toBe('customer_declined');
    expect(data.typedReport.todaysResult).toEqual({ headline: DECLINED_VISIT_COPY.headline, body: DECLINED_VISIT_COPY.body });
    // Nothing was checked: no finding, no gauge.
    expect(data.typedReport.findings).toEqual([]);
    expect(data.activity).toBeNull();
    for (const question of ['What did you find today?', 'What should I watch for next?', 'Is it working?']) {
      expect(answerServiceReportQuestion({ question, data })).toBe(DECLINED_VISIT_COPY.body);
    }
    expect(answerServiceReportQuestion({ question: 'When is my next service?', data })).not.toBe(DECLINED_VISIT_COPY.body);
    const end = data.visitTimeline.events.find((event) => event.type === 'service_completed');
    expect(end).toMatchObject({ label: 'Visit ended', customerDescription: DECLINED_VISIT_COPY.timelineDescription });
    expect(JSON.stringify([data.typedReport.todaysResult, data.visitTimeline, data.workflowEvents, data.summary])).not.toMatch(WORK_CLAIM);
  });

  test('the technician’s reviewed report is still the body', async () => {
    const { todaysResult } = (await build('rodent_bait_station', 'rodent', { bait_consumption: 'Light' }, { indicatorKey: 'rodent_activity', label: 'Bait Station Activity', score: 2 }, { technicianReportBody: 'The customer asked us not to service today.' })).typedReport;
    expect(todaysResult).toEqual({ headline: DECLINED_VISIT_COPY.headline, body: 'The customer asked us not to service today.', bodySource: 'technician_report' });
  });

  test('its copy passes the customer copy screen', () => {
    expect(Object.values(DECLINED_VISIT_COPY).flatMap((line) => findBannedCustomerCopy(line))).toEqual([]);
  });

  test('a termite visit gets this card, not the station dashboard', async () => {
    const prev = process.env.TERMITE_REPORT_V2;
    process.env.TERMITE_REPORT_V2 = 'true';
    try {
      const values = { total_stations: '4', stations_checked: '0', termite_activity: 'None observed' };
      const snapshot = buildTypedReportSnapshot({ projectType: 'termite_bait_station', values, serviceLabel: 'Fixture Service' });
      const service = serviceRowForSnapshot(snapshot, { service_line: 'termite' });
      const dashboard = (visitOutcome) => attachTermiteReportV2({ typedReport: snapshot, termiteBaitStage: 'monitoring', visitOutcome }, service).termiteReportV2;
      expect(dashboard('customer_declined')).toBeUndefined();
      expect(dashboard('completed')).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.TERMITE_REPORT_V2;
      else process.env.TERMITE_REPORT_V2 = prev;
    }
  });
});
