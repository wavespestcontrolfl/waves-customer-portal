const {
  runOpsIntegrityDailyCheck,
  OPS_KEY,
  RETIRES_AFTER_ET,
  CANDIDATE_PAGE_SIZE,
  _private: { filterSingleVisitProjectBacked, composeDigest },
} = require('../services/ops-integrity-daily-check');

function makeKnex({ prepayRows = [], projectPages = [[]], tfCustomers = [], tfEstimates = [], relayBotAniEstimates = [], relayCustomerRows = [] } = {}) {
  let currentOffset = 0;
  return jest.fn((table) => {
    const t = String(table);
    const isServices = t.startsWith('scheduled_services');
    const isProjects = t.startsWith('projects');
    const isCustomers = t.startsWith('customers');
    const isEstimates = t.startsWith('estimates');
    const isCallLog = t.startsWith('call_log');
    let joined = false;
    const chain = {
      join: jest.fn(() => { joined = true; return chain; }),
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereNotNull: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      whereNotIn: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orWhere: jest.fn(() => chain),
      modify: jest.fn((fn) => { fn(chain); return chain; }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      offset: jest.fn((n) => {
        currentOffset = n;
        return chain;
      }),
      select: jest.fn(async () => {
        if (isServices) return prepayRows;
        if (isCustomers) return tfCustomers;
        if (isEstimates) return joined ? relayBotAniEstimates : tfEstimates;
        if (isCallLog) return relayCustomerRows;
        if (isProjects) {
          const pageIndex = Math.floor(currentOffset / CANDIDATE_PAGE_SIZE);
          return projectPages[pageIndex] || [];
        }
        return [];
      }),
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
    expect(res).toEqual({ retired: false, prepayFindings: [], unclosedProjects: [], aiCallerFindings: [] });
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
    expect(res).toEqual({ retired: true, prepayFindings: [], unclosedProjects: [], aiCallerFindings: [] });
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

  test('paginates candidates so non-project-backed rows on page 1 do not hide eligible projects on page 2', async () => {
    const page1 = Array.from({ length: CANDIDATE_PAGE_SIZE }, (_, idx) => ({
      project_id: `skip-${idx}`,
      scheduled_service_id: `svc-skip-${idx}`,
      project_type: 'general',
      service_type: 'Quarterly Pest Control',
      visit_status: 'on_site',
      scheduled_date: '2026-12-17',
      sent_at: '2026-12-17T20:00:00.000Z',
      first_name: 'Synthetic',
      last_name: `Skip${idx}`,
    }));
    const page2 = [{
      project_id: 'proj-page2',
      scheduled_service_id: 'svc-wdo-2',
      project_type: 'wdo_inspection',
      service_type: 'WDO Inspection Service',
      visit_status: 'on_site',
      scheduled_date: '2026-12-16',
      sent_at: '2026-12-16T20:00:00.000Z',
      first_name: 'Synthetic',
      last_name: 'PageTwo',
    }];
    const knex = makeKnex({ projectPages: [page1, page2] });
    knex.raw = (sql) => sql;
    const deliver = jest.fn(async (opts) => ({ ok: true, key: opts.key }));
    const res = await runOpsIntegrityDailyCheck({
      knex,
      now: new Date('2026-12-18T04:34:00.000Z'),
      deliver,
      retire: jest.fn(),
      resolveProfile: jest.fn(async (svc) => (
        svc.id === 'svc-wdo-2'
          ? { projectBacked: true, followupPolicy: 'none' }
          : { projectBacked: false, followupPolicy: 'none' }
      )),
    });
    expect(res.unclosedProjects.map((p) => p.project_id)).toEqual(['proj-page2']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('delivers ops digest with fallOff=true when either check finds rows', async () => {
    const prepayRows = [{
      id: 'visit-1',
      scheduled_date: '2027-01-22',
      service_type: 'Quarterly Pest Control Service',
      prepaid_amount: '111.15',
      status: 'pending',
      first_name: 'Synthetic',
      last_name: 'CustomerA',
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
      first_name: 'Synthetic',
      last_name: 'CustomerB',
    }];
    const knex = makeKnex({ prepayRows, projectPages: [projectRows] });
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
    expect(digest.text).toContain('Synthetic CustomerA');
    expect(digest.text).toContain('Synthetic CustomerB');
    expect(digest.text).toContain(RETIRES_AFTER_ET);
  });

  test('Check 3 alerts on local-ANI bot relay drafts, toll-free records, and AI-relay linked customers', async () => {
    const knex = makeKnex({
      tfCustomers: [{ id: 'cust-tf-1', first_name: 'Bot', last_name: null, phone: '+18555550192' }],
      tfEstimates: [{ id: 'est-tf-1', customer_name: 'Bot', customer_phone: '+18555550192', status: 'draft' }],
      relayBotAniEstimates: [{ id: 'est-local-bot-1', customer_name: 'Homeowner', customer_phone: '+13195550194', status: 'draft', call_id: 'call-local-1' }],
      relayCustomerRows: [{ call_id: 'call-rel-1', customer_id: 'cust-rel-1', first_name: 'Bot', last_name: null, phone: '+13195550194' }],
    });
    knex.raw = (sql) => sql;
    const deliver = jest.fn(async (opts) => ({ ok: true, key: opts.key }));
    const res = await runOpsIntegrityDailyCheck({
      knex,
      now: new Date('2026-12-19T04:34:00.000Z'),
      deliver,
      retire: jest.fn(),
      resolveProfile: jest.fn(async () => ({ projectBacked: false, followupPolicy: 'none' })),
    });
    expect(res.aiCallerFindings.map((f) => f.key)).toEqual([
      'tf_cust:cust-tf-1',
      'tf_est:est-tf-1',
      'ai_relay_est:est-local-bot-1',
      'ai_relay_cust:call-rel-1',
    ]);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      count: 4,
      itemKeys: ['tf_cust:cust-tf-1', 'tf_est:est-tf-1', 'ai_relay_est:est-local-bot-1', 'ai_relay_cust:call-rel-1'],
    }));
  });
});
