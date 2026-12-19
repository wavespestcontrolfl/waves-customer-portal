'use strict';

const {
  EmploymentPeriodError,
  parseEmploymentEndedOnInput,
  syncEmploymentPeriods,
  isEmployedOnDate,
} = require('../services/technician-employment-periods');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

function createPeriodTrx(initialPeriods = []) {
  const periods = initialPeriods.map((p, idx) => ({ id: `p-${idx + 1}`, ...p }));
  const techUpdates = [];
  const fn = jest.fn((table) => {
    let filter = {};
    let onlyOpen = false;
    const chain = {
      where(arg) {
        if (arg && typeof arg === 'object') filter = { ...filter, ...arg };
        return chain;
      },
      whereNot(col, val) {
        filter[`not_${col}`] = val;
        return chain;
      },
      whereNull(col) {
        if (col === 'ended_on') onlyOpen = true;
        return chain;
      },
      whereNotNull(col) {
        if (col === 'ended_on') filter.onlyClosed = true;
        return chain;
      },
      orderBy() { return chain; },
      first: jest.fn(async () => {
        if (table !== 'technician_employment_periods') return null;
        let list = periods.filter((p) => (!filter.technician_id || p.technician_id === filter.technician_id));
        if (filter.not_id) list = list.filter((p) => p.id !== filter.not_id);
        if (onlyOpen) list = list.filter((p) => p.ended_on == null);
        if (filter.onlyClosed) list = list.filter((p) => p.ended_on != null);
        list.sort((a, b) => (a.started_on < b.started_on ? 1 : -1));
        return list[0] || null;
      }),
      select: jest.fn(async () => {
        if (table !== 'technician_employment_periods') return [];
        return periods.filter((p) => (!filter.technician_id || p.technician_id === filter.technician_id));
      }),
      insert: jest.fn(async (row) => {
        if (table === 'technician_employment_periods') {
          periods.push({ id: `p-${periods.length + 1}`, ...row });
        }
        return [1];
      }),
      update: jest.fn(async (patch) => {
        if (table === 'technician_employment_periods') {
          const target = periods.find((p) => p.id === filter.id);
          if (target) Object.assign(target, patch);
        } else if (table === 'technicians') {
          techUpdates.push({ id: filter.id, ...patch });
        }
        return 1;
      }),
      del: jest.fn(async () => {
        if (table === 'technician_employment_periods' && filter.id) {
          const idx = periods.findIndex((p) => p.id === filter.id);
          if (idx >= 0) periods.splice(idx, 1);
        }
        return 1;
      }),
    };
    return chain;
  });
  fn.raw = jest.fn((sql) => sql);
  fn.fn = { now: () => new Date() };
  fn.periods = periods;
  fn.techUpdates = techUpdates;
  return fn;
}

describe('PR 1B Post-Exit Commission Cutoff & Employment Periods Guard Suite', () => {
  test('GUARD 1 (P0 #1 & #2): first activation uses hire_date; active -> prospective and active -> inactive both close period and preserve gap across rehire', async () => {
    const trx = createPeriodTrx();
    await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'prospective', nextStatus: 'active',
      hireDate: '2026-08-01', today: '2026-09-10',
    });
    expect(trx.periods).toHaveLength(1);
    expect(trx.periods[0]).toMatchObject({ started_on: '2026-08-01', ended_on: null });

    // Demoting active -> prospective MUST close the open period (preserving gap history)
    await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'prospective',
      hireDate: '2026-08-01', today: '2026-09-15',
    });
    expect(trx.periods[0].ended_on).toBe('2026-09-15');

    // Rehire opens a NEW period starting on rehire date without erasing the prior separation gap
    await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'prospective', nextStatus: 'active',
      hireDate: '2026-08-01', today: '2026-10-01',
    });
    expect(trx.periods).toHaveLength(2);
    expect(trx.periods[1]).toMatchObject({ started_on: '2026-10-01', ended_on: null });

    const state = { status: 'active', employmentEndedOn: null, periods: trx.periods };
    expect(isEmployedOnDate(state, '2026-09-15')).toBe(true); // last day employed
    expect(isEmployedOnDate(state, '2026-09-16')).toBe(false); // separation gap!
    expect(isEmployedOnDate(state, '2026-09-30')).toBe(false); // separation gap!
    expect(isEmployedOnDate(state, '2026-10-01')).toBe(true); // rehired!
  });

  test('GUARD 2 (P0 #3): inconsistent admin edits throw EmploymentPeriodError (rolling back tx)', async () => {
    const trx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-08-01', ended_on: null }]);
    // Setting employmentEndedOn while active -> 400
    await expect(syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'active',
      parsedEndedOn: parseEmploymentEndedOnInput('2026-09-15'),
    })).rejects.toThrow(EmploymentPeriodError);

    // Clearing employmentEndedOn while inactive -> 400
    await expect(syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'inactive', nextStatus: 'inactive',
      parsedEndedOn: parseEmploymentEndedOnInput(null),
    })).rejects.toThrow(EmploymentPeriodError);

    // Setting separation date before period start -> 400
    await expect(syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      parsedEndedOn: parseEmploymentEndedOnInput('2026-07-15'),
    })).rejects.toThrow(EmploymentPeriodError);

    // Impossible calendar date rejected cleanly
    expect(parseEmploymentEndedOnInput('2027-02-30').error).toMatch(/YYYY-MM-DD/);
  });

  test('GUARD 3 (Eligibility boundary & unknown exit fail-closed): inactive tech earns on-or-before separation, $0 after, and fails closed without verified exit date', () => {
    const separated = {
      status: 'inactive',
      employmentEndedOn: '2026-09-17',
      periods: [{ started_on: '2026-08-01', ended_on: '2026-09-17' }],
    };
    expect(isEmployedOnDate(separated, '2026-09-16')).toBe(true);
    expect(isEmployedOnDate(separated, '2026-09-17')).toBe(true);
    expect(isEmployedOnDate(separated, '2026-09-18')).toBe(false);
    expect(isEmployedOnDate(separated, '2026-07-31')).toBe(false);
    // Inactive tech with unknown historical separation date (no periods, no employmentEndedOn) fails closed
    expect(isEmployedOnDate({ status: 'inactive', employmentEndedOn: null, periods: [] }, '2026-09-16')).toBe(false);
  });

  test('GUARD 4 (P0 #2): revoking a future-dated hire before start date cancels unstarted period so access revocation completes', async () => {
    const trx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2027-01-04', ended_on: null }]);
    const res = await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      hireDate: '2027-01-04', today: '2026-12-20',
    });
    expect(res).toMatchObject({ ok: true, employmentEndedOn: null, cancelledUnstarted: true });
    expect(trx.periods).toHaveLength(0);
    expect(trx.techUpdates.at(-1)).toMatchObject({ id: TECH_ID, employment_ended_on: null });
  });

  test('GUARD 5 (P0 #3): hire_date corrections sync open period started_on without erasing prior separation gaps', async () => {
    // Single-stint active tech: correcting hire_date earlier updates open period start ONLY when hireDateChanged=true
    const trx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-09-15', ended_on: null }]);
    await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'active',
      hireDate: '2026-09-01', hireDateChanged: false, today: '2026-09-20',
    });
    expect(trx.periods[0].started_on).toBe('2026-09-15'); // unchanged hire_date never backdates legacy reactivation!
    await syncEmploymentPeriods(trx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'active',
      hireDate: '2026-09-01', hireDateChanged: true, today: '2026-09-20',
    });
    expect(trx.periods[0].started_on).toBe('2026-09-01');

    // Rehired tech: original earlier hire_date does NOT collapse gap; later rehire start updates cleanly
    const rehireTrx = createPeriodTrx([
      { technician_id: TECH_ID, started_on: '2026-08-01', ended_on: '2026-09-15' },
      { technician_id: TECH_ID, started_on: '2026-10-01', ended_on: null },
    ]);
    await syncEmploymentPeriods(rehireTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'active',
      hireDate: '2026-08-01', hireDateChanged: true, today: '2026-10-05',
    });
    expect(rehireTrx.periods[1].started_on).toBe('2026-10-01'); // gap preserved!
    await syncEmploymentPeriods(rehireTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'active',
      hireDate: '2026-10-03', hireDateChanged: true, today: '2026-10-05',
    });
    expect(rehireTrx.periods[1].started_on).toBe('2026-10-03');
  });

  test('GUARD 6 (P0 #1, #5, #6): legacy inactive reactivation starts today (no gap backfill); offboarding honors paidWeekMinimumLastDay; missing-period reconstruction falls back to createdAt', async () => {
    // P0 #1: Reactivating legacy inactive tech with NO period history must NOT backdate to old hire_date
    const legacyTrx = createPeriodTrx([]);
    await syncEmploymentPeriods(legacyTrx, {
      technicianId: TECH_ID, previousStatus: 'inactive', nextStatus: 'active',
      hireDate: '2025-01-15', today: '2026-10-01',
    });
    expect(legacyTrx.periods).toEqual([expect.objectContaining({ started_on: '2026-10-01', ended_on: null })]);

    // P0 #5: Offboarding on Monday with Friday paidWeekMinimumLastDay closes on Friday (and ignores prior-hire last day)
    const fridayTrx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-08-01', ended_on: null }]);
    const friRes = await syncEmploymentPeriods(fridayTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      hireDate: '2026-08-01', paidWeekMinimumLastDay: '2026-09-18', today: '2026-09-21',
    });
    expect(friRes.employmentEndedOn).toBe('2026-09-18');
    expect(fridayTrx.periods[0].ended_on).toBe('2026-09-18');

    const staleLastDayTrx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-10-01', ended_on: null }]);
    const staleRes = await syncEmploymentPeriods(staleLastDayTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      hireDate: '2026-10-01', paidWeekMinimumLastDay: '2026-09-18', today: '2026-10-10',
    });
    expect(staleRes.employmentEndedOn).toBe('2026-10-10'); // stale prior-hire last day ignored!

    // P0 #6: Registered tech without hire_date or open period uses createdAt ET on deactivation (not 1-day period)
    const regTrx = createPeriodTrx([]);
    await syncEmploymentPeriods(regTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      hireDate: null, createdAt: '2026-08-10T14:00:00Z', today: '2026-09-20',
    });
    expect(regTrx.periods[0]).toMatchObject({ started_on: '2026-08-10', ended_on: '2026-09-20' });

    // P0 #2 (Round 3): Active tech with recorded paidWeekMinimumLastDay stops earning after last day even before deactivation
    const activeLeaving = {
      status: 'active',
      employmentEndedOn: null,
      paidWeekMinimumLastDay: '2026-09-18',
      periods: [{ started_on: '2026-08-01', ended_on: null }],
    };
    expect(isEmployedOnDate(activeLeaving, '2026-09-18')).toBe(true);
    expect(isEmployedOnDate(activeLeaving, '2026-09-19')).toBe(false);
    // Prior-stint paidWeekMinimumLastDay (< current period started_on) is ignored for rehired active tech
    const rehiredWithStaleLastDay = {
      status: 'active',
      employmentEndedOn: null,
      paidWeekMinimumLastDay: '2026-09-18',
      periods: [
        { started_on: '2026-08-01', ended_on: '2026-09-18' },
        { started_on: '2026-10-01', ended_on: null },
      ],
    };
    expect(isEmployedOnDate(rehiredWithStaleLastDay, '2026-10-05')).toBe(true);

    // Round 4 P0 #1: correcting exit date without hireDateChanged must NOT backdate a legacy rehire period
    const legacyExitTrx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-10-01', ended_on: '2026-10-15' }]);
    await syncEmploymentPeriods(legacyExitTrx, {
      technicianId: TECH_ID, previousStatus: 'inactive', nextStatus: 'inactive',
      hireDate: '2025-01-15', hireDateChanged: false,
      parsedEndedOn: parseEmploymentEndedOnInput('2026-10-12'),
    });
    expect(legacyExitTrx.periods[0]).toMatchObject({ started_on: '2026-10-01', ended_on: '2026-10-12' });

    // Round 4 P0 #2: simultaneous hire_date correction + offboarding applies new started_on before closing
    const offboardHireTrx = createPeriodTrx([{ technician_id: TECH_ID, started_on: '2026-09-01', ended_on: null }]);
    await syncEmploymentPeriods(offboardHireTrx, {
      technicianId: TECH_ID, previousStatus: 'active', nextStatus: 'inactive',
      hireDate: '2026-10-01', hireDateChanged: true,
      parsedEndedOn: parseEmploymentEndedOnInput('2026-10-15'),
    });
    expect(offboardHireTrx.periods[0]).toMatchObject({ started_on: '2026-10-01', ended_on: '2026-10-15' });

    // Round 5 P0 #4: legacy inactive tech without period history cannot launder gap via inactive -> prospective
    const launderTrx = createPeriodTrx([]);
    await expect(syncEmploymentPeriods(launderTrx, {
      technicianId: TECH_ID, previousStatus: 'inactive', nextStatus: 'prospective',
      hireDate: '2025-01-15',
    })).rejects.toThrow(EmploymentPeriodError);
  });
});
