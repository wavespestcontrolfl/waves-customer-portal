const {
  runOpsIntegrityDailyCheck,
  OPS_KEY,
  RETIRES_AFTER_ET,
  _private: { filterSingleVisitProjectBacked, composeDigest },
} = require('../services/ops-integrity-daily-check');

function makeKnex({ prepayRows = [], projectRows = [] } = {}) {
  return jest.fn((table) => {
    const isServices = String(table).startsWith('scheduled_services');
    const rows = isServices ? prepayRows : projectRows;
    const chain = {
      join: jest.fn(() => chain),
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereNotNull: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      whereNotIn: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      select: jest.fn(async () => rows),
    };
    return chain;
  });
}

describe('ops-integrity-daily-check (read-only)', () => {
  test('retires cleanly when neither check has findings', async () => {
    const knex = makeKnex();
    knex.raw = (sql) => sql;
    const deliver = jest.fn();
    const retire = jest.fn(async () => ({ closed: 1 }));
    const res = await runOpsIntegrityDailyCheck({
      knex,
      now: new Date('2026-12-18T04:34:00.000Z'),
      deliver,
      retire,
      resolveProfile: jest.fn(async () => ({ projectBacked: true, followupPolicy: 'none' })),
    });
    expect(res).toEqual({ retired: false, prepayFindings: [], unclosedProjects: [] });
    expect(retire).toHaveBeenCalledWith(OPS_KEY);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('self-retires and skips queries after RETIRES_AFTER_ET', async () => {
    const knex = makeKnex({ prepayRows: [{ id: 'v1' }] });
    knex.raw = (sql) => sql;
    const deliver = jest.fn();
    const retire = jest.fn(async () => ({ closed: 0 }));
    const res = await runOpsIntegrityDailyCheck({
      knex,
      now: new Date('2027-04-02T04:34:00.000Z'),
      deliver,
      retire,
    });
    expect(RETIRES_AFTER_ET).toBe('2027-03-31');
    expect(res).toEqual({ retired: true, prepayFindings: [], unclosedProjects: [] });
    expect(knex).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledWith(OPS_KEY);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('skips non-project-backed and auto-schedule multi-visit projects in Check 2', async () => {
    const candidates = [
      { project_id: 'p-wdo', scheduled_service_id: 's-1', project_type: 'wdo_inspection', service_type: 'WDO Inspection Service' },
      { project_id: 'p-multi', scheduled_service_id: 's-2', project_type: 'bed_bug', service_type: 'Bed Bug Treatment' },
      { project_id: 'p-report', scheduled_service_id: 's-3', project_type: 'general', service_type: 'Quarterly Pest Control' },
    ];
    const resolveProfile = jest.fn(async (svc) => {
      if (svc.id === 's-1') return { projectBacked: true, followupPolicy: 'none' };
      if (svc.id === 's-2') return { projectBacked: true, followupPolicy: 'auto_schedule' };
      return { projectBacked: false, followupPolicy: 'none' };
    });
    const kept = await filterSingleVisitProjectBacked(candidates, {}, resolveProfile);
    expect(kept.map((r) => r.project_id)).toEqual(['p-wdo']);
  });

  test('delivers ops digest with fallOff=true when either check finds rows', async () => {
    const prepayRows = [{
      id: 'visit-1',
      scheduled_date: '2027-01-22',
      service_type: 'Quarterly Pest Control Service',
      prepaid_amount: '111.15',
      status: 'pending',
      first_name: 'Gene',
      last_name: 'Jentil',
    }];
    const projectRows = [{
      project_id: 'proj-1',
      project_type: 'wdo_inspection',
      project_status: 'sent',
      sent_at: '2026-12-17T22:28:21.061Z',
      scheduled_service_id: 'svc-1',
      service_id: 'cat-1',
      service_type: 'WDO Inspection Service',
      visit_status: 'on_site',
      scheduled_date: '2026-12-17',
      first_name: 'Angela',
      last_name: 'Cozzi',
    }];
    const knex = makeKnex({ prepayRows, projectRows });
    knex.raw = (sql) => sql;
    const deliver = jest.fn(async (opts) => ({ ok: true, key: opts.key }));
    const retire = jest.fn();
    const res = await runOpsIntegrityDailyCheck({
      knex,
      now: new Date('2026-12-18T04:34:00.000Z'),
      deliver,
      retire,
      resolveProfile: jest.fn(async () => ({ projectBacked: true, followupPolicy: 'none' })),
    });
    expect(res.prepayFindings).toHaveLength(1);
    expect(res.unclosedProjects).toHaveLength(1);
    expect(retire).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      fallOff: true,
      key: OPS_KEY,
      dedupeKey: OPS_KEY,
      refreshOnDedupe: true,
      count: 2,
      itemKeys: ['prepay:visit-1', 'project:proj-1'],
    }));
    const digest = composeDigest(prepayRows, projectRows);
    expect(digest.text).toContain('Gene Jentil');
    expect(digest.text).toContain('Angela Cozzi');
    expect(digest.text).toContain(RETIRES_AFTER_ET);
  });
});
