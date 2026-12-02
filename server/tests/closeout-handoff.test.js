// server/tests/closeout-handoff.test.js
//
// Phase 1B Part 1 unit tests:
// - loadLastTechHandoff: redacts access codes, collapses whitespace, caps length, fails soft
// - flagShortDwellIfNeeded: flags <8m treatment stops quietly (bell:false, ownerOnly:true),
//   skips assessments/callbacks/backfills/incomplete/adjusted>=8m stops, obeys admin alert rules.
const {
  HANDOFF_MAX_CHARS,
  loadLastTechHandoff,
  flagShortDwellIfNeeded,
  summarizeHandoffNote,
} = require('../services/closeout-handoff');
const { breaksAlertRules } = require('../services/admin-alert-compose');

function fakeKnexWithRow(row, { throws = false, spy = null } = {}) {
  const chain = {
    join: (...a) => { spy?.join?.(...a); return chain; },
    leftJoin: (...a) => { spy?.leftJoin?.(...a); return chain; },
    where: (...a) => { spy?.where?.(...a); return chain; },
    whereNull: (...a) => { spy?.whereNull?.(...a); return chain; },
    whereNot: (...a) => { spy?.whereNot?.(...a); return chain; },
    orderBy: (...a) => { spy?.orderBy?.(...a); return chain; },
    first: async (...a) => {
      spy?.first?.(...a);
      if (throws) throw new Error('db down');
      return row;
    },
  };
  return () => chain;
}

describe('summarizeHandoffNote & loadLastTechHandoff', () => {
  test('redacts access codes, collapses whitespace, and caps length at HANDOFF_MAX_CHARS', async () => {
    const longNote = `  Gate code 1234. Treated kitchen pantry and exterior perimeter along lanai. ${'Checked baseboards thoroughly. '.repeat(8)}  `;
    const knex = fakeKnexWithRow({
      service_date: '2026-11-18',
      tech_name: 'Adam Smith',
      technician_notes: longNote,
    });

    const result = await loadLastTechHandoff({
      knex,
      customerId: 'cust-1',
      propertyId: 'prop-1',
      serviceLine: 'pest',
      excludeServiceId: 'svc-2',
    });

    expect(result).toEqual({
      date: 'Nov 18',
      techName: 'Adam Smith',
      summary: expect.any(String),
    });
    expect(result.summary).not.toContain('1234');
    expect(result.summary.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(result.summary.startsWith('Gate code [redacted].')).toBe(true);
  });

  test('scopes missing propertyId with whereNull and filters sr.service_date <= beforeDate', async () => {
    const whereCalls = [];
    const whereNullCalls = [];
    const knex = fakeKnexWithRow(
      { service_date: '2026-11-18', tech_name: 'Adam', technician_notes: 'Treated perimeter.' },
      { spy: { where: (...a) => whereCalls.push(a), whereNull: (...a) => whereNullCalls.push(a) } },
    );

    await loadLastTechHandoff({
      knex,
      customerId: 'cust-1',
      propertyId: null,
      serviceLine: 'pest',
      beforeDate: '2026-12-01',
    });

    expect(whereNullCalls).toEqual([['ss.property_id']]);
    expect(whereCalls).toContainEqual(['sr.service_date', '<=', '2026-12-01']);
  });

  test('returns null on blank note, missing inputs, or DB failure (fails soft)', async () => {
    expect(summarizeHandoffNote('   ')).toBe('');
    expect(await loadLastTechHandoff({ knex: fakeKnexWithRow(null), customerId: null, serviceLine: 'pest' })).toBeNull();
    expect(await loadLastTechHandoff({ knex: fakeKnexWithRow(null), customerId: 'cust-1', serviceLine: 'pest' })).toBeNull();
    expect(await loadLastTechHandoff({
      knex: fakeKnexWithRow({ service_date: '2026-11-18', technician_notes: '   ' }),
      customerId: 'cust-1',
      serviceLine: 'pest',
    })).toBeNull();
    expect(await loadLastTechHandoff({
      knex: fakeKnexWithRow(null, { throws: true }),
      customerId: 'cust-1',
      serviceLine: 'pest',
    })).toBeNull();
  });
});

describe('flagShortDwellIfNeeded', () => {
  const baseSvc = {
    id: '11111111-1111-1111-1111-111111111111',
    customer_id: 'cust-1',
    technician_id: 'tech-2',
    tech_name: 'Jordan Lee',
    first_name: 'Pat',
    last_name: 'Jones',
    service_type: 'Quarterly Pest Control',
    service_key: 'pest_general_quarterly',
    actual_start_time: '2026-12-01T14:00:00.000Z',
    is_callback: false,
  };

  test('raises quiet owner-only fyi alert when dwell is under 8 minutes', async () => {
    const raiseAlert = jest.fn(async () => ({ id: 'alert-1' }));
    const res = await flagShortDwellIfNeeded({
      svc: baseSvc,
      record: { id: 'rec-1', status: 'completed' },
      completionEndedAt: new Date('2026-12-01T14:05:30.000Z'),
      completionProfile: { serviceKey: 'pest_general_quarterly' },
      raiseAlert,
    });

    expect(res).toEqual({ flagged: true, elapsedMinutes: 5 });
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = raiseAlert.mock.calls[0];
    expect(category).toBe('service');
    expect(spec).toMatchObject({
      area: 'Schedule',
      action: 'Short stop under 8 min',
      severity: 'fyi',
      who: 'person',
      doneWhen: 'short_stop_reviewed',
    });
    expect(spec.why).toContain('Jordan closed Pat Jones');
    expect(spec.why).toContain('in 5 min.');
    expect(breaksAlertRules(spec.why)).toBe(false);
    expect(opts).toMatchObject({
      fyiRow: true,
      bell: false,
      dedupeKey: `short-dwell:${baseSvc.id}`,
      metadata: {
        ownerOnly: true,
        feed: 'activity',
        serviceId: baseSvc.id,
        serviceRecordId: 'rec-1',
        elapsedMinutes: 5,
        technicianId: 'tech-2',
      },
    });
  });

  test('sanitizes dotted or bracketed customer/service names so alert rules never trip', async () => {
    const raiseAlert = jest.fn(async () => ({ id: 'alert-2' }));
    const res = await flagShortDwellIfNeeded({
      svc: {
        ...baseSvc,
        first_name: 'Dr. St.',
        last_name: 'Augustine [VIP]',
        service_type: 'Quarterly_Pest! Follow. Next',
      },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      raiseAlert,
    });
    expect(res.flagged).toBe(true);
    const [, spec] = raiseAlert.mock.calls[0];
    expect(breaksAlertRules(spec.why)).toBe(false);
  });

  test('falls back to check_in_time / arrived_at and skips stops >=8m, missing arrival, backfills, incomplete, callbacks, assessments, and effectiveTimeOnSite >=8m', async () => {
    const raiseAlert = jest.fn();
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, actual_start_time: null, check_in_time: '2026-12-01T14:02:00.000Z' },
      completionEndedAt: new Date('2026-12-01T14:05:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: true, elapsedMinutes: 3 });
    raiseAlert.mockClear();
    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:08:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, actual_start_time: null, check_in_time: null, arrived_at: null, on_site_at: null },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });
    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      effectiveTimeOnSite: 12,
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'duration_ok_or_missing' });
    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      isBackfill: true,
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'not_eligible' });
    expect(await flagShortDwellIfNeeded({
      svc: baseSvc,
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      isIncomplete: true,
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'not_eligible' });
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, is_callback: true },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'not_eligible' });
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, service_key: 'lawn_assessment', service_type: 'Lawn Assessment' },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'not_eligible' });
    expect(await flagShortDwellIfNeeded({
      svc: { ...baseSvc, time_on_site_adjusted_minutes: 15 },
      completionEndedAt: new Date('2026-12-01T14:04:00.000Z'),
      raiseAlert,
    })).toEqual({ flagged: false, reason: 'adjusted_above_threshold' });
    expect(raiseAlert).not.toHaveBeenCalled();
  });
});
