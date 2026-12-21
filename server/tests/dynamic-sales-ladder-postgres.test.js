// Real PostgreSQL transactions (rolled back): Dynamic Sales Ladder & 4-Layer Cancellation Ledger (PR 2).
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const {
  readTechnicianLadderSnapshot,
  recordRouteCancelAudit,
} = require('../services/dynamic-sales-ladder');

jest.setTimeout(60000);

postgres('Dynamic Sales Commission Ladder & Cancellation Ledger (PostgreSQL)', () => {
  let database;
  let trx;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  const prevGate = process.env.GATE_DYNAMIC_SALES_LADDER;
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => {
    if (prevGate === undefined) delete process.env.GATE_DYNAMIC_SALES_LADDER;
    else process.env.GATE_DYNAMIC_SALES_LADDER = prevGate;
    if (trx) await trx.rollback();
    trx = null;
  });

  it('computes rolling 90-day ladder snapshot with Visit #2 cancel guard and 50/50 annual prepay pending/offset totals', async () => {
    const techId = randomUUID();
    const custId = randomUUID();
    await trx('technicians').insert({ id: techId, name: 'Sample Ladder Tech', role: 'technician', employment_type: 'w2', employment_status: 'active', active: true });
    await trx('customers').insert({ id: custId, first_name: 'Sample', last_name: 'Homeowner', phone: '+19415550199' });

    const makeEst = async () => {
      const [row] = await trx('estimates').insert({ customer_id: custId, customer_name: 'Sample Homeowner', status: 'accepted' }).returning('id');
      return row.id || row;
    };

    // 5 active recurring plans (including termite & rodent at 5%/7.5%/10% steps) + 1 annual prepay + 1 non-exempt early cancel + 1 exempt move cancel
    for (let i = 0; i < 5; i += 1) {
      await trx('commission_plan_events').insert({
        estimate_id: await makeEst(), technician_id: techId, customer_id: custId,
        service_category: i === 0 ? 'termite' : (i === 1 ? 'rodent' : 'pest'),
        is_recurring: true, accepted_on: '2027-02-01',
        locked_rate_bps: i < 2 ? 500 : 750, ladder_tier: i < 2 ? 'starter' : 'builder',
      });
    }
    await trx('commission_plan_events').insert({
      estimate_id: await makeEst(), technician_id: techId, customer_id: custId,
      service_category: 'mosquito', is_recurring: true, is_annual_prepay: true, accepted_on: '2027-02-10',
      visit_1_completed_on: '2027-02-12', locked_rate_bps: 1000, ladder_tier: 'pro',
      prepay_total_cash_cents: 60000, prepay_paid_commission_cents: 3000, prepay_refunded_cash_cents: 0,
    });
    await trx('commission_plan_events').insert({
      estimate_id: await makeEst(), technician_id: techId, customer_id: custId,
      service_category: 'pest', is_recurring: true, accepted_on: '2027-01-20',
      cancelled_on: '2027-02-20', cancel_reason_code: 'results_pest', cancel_exempt: false,
      locked_rate_bps: 500, ladder_tier: 'starter',
    });
    await trx('commission_plan_events').insert({
      estimate_id: await makeEst(), technician_id: techId, customer_id: custId,
      service_category: 'tree_shrub', is_recurring: true, accepted_on: '2027-01-22',
      cancelled_on: '2027-02-22', cancel_reason_code: 'moving_or_property_change', cancel_exempt: true,
      locked_rate_bps: 500, ladder_tier: 'starter',
    });

    const snap = await readTechnicianLadderSnapshot(techId, { asOfDate: '2027-03-01', todayDate: '2027-03-01' }, trx);
    // Offer v11 single early-cancel exclusion: 6 active plans -> effectivePlans90d = 6 (Pro 10%), no double subtraction!
    expect(snap).toMatchObject({
      activePlans90d: 6,
      earlyCancels90d: 1,
      exemptCancels90d: 1,
      effectivePlans90d: 6,
      tier: 'pro',
      tierRateBps: 1000,
      prepayAwaitingVisit2Cents: 3000,
      pendingRefundOffsetCents: 0,
      shadowDeltaVsFlat10Cents: 0,
    });

    // DB CHECK refuses invalid rates (e.g. 600 bps) and negative milestone values
    const spRate = await trx.transaction();
    await expect(spRate('commission_plan_events').insert({
      estimate_id: await makeEst(), technician_id: techId, customer_id: custId,
      service_category: 'pest', is_recurring: true, accepted_on: '2027-02-15', locked_rate_bps: 600,
    })).rejects.toThrow(/commission_plan_events_rate_check/);
    await spRate.rollback().catch(() => {});
  });

  it('logs route cancellations idempotently under GATE_DYNAMIC_SALES_LADDER with $0 pay impact and enforces CHECK (pay_impact_cents = 0) at DB level', async () => {
    const techId = randomUUID();
    const custId = randomUUID();
    await trx('technicians').insert({ id: techId, name: 'Sample Route Tech', role: 'technician', employment_type: 'w2', employment_status: 'active', active: true });
    await trx('customers').insert({ id: custId, first_name: 'Sample', last_name: 'Route', phone: '+19415550188' });
    const [cRow] = await trx('cancellation_cases').insert({ customer_id: custId, reason_code: 'price', resolution_outcome: 'declined', status: 'committed' }).returning('id');
    const caseId = cRow.id || cRow;

    // Dark gate writes nothing
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    const dark = await recordRouteCancelAudit({
      customerId: custId, cancellationCaseId: caseId, resolutionOutcome: 'declined',
      lastTechnicianId: techId, serviceFamily: 'pest_control', reasonCode: 'price', cancelledOn: '2027-02-15',
    }, trx);
    expect(dark).toEqual({ logged: false, reason: 'gate_dark', payImpactCents: 0 });

    // Gate ON writes idempotently via nullable UNIQUE (cancellation_case_id) and permits multiple NULL case rows
    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    const first = await recordRouteCancelAudit({
      customerId: custId, cancellationCaseId: caseId, resolutionOutcome: 'declined',
      lastTechnicianId: techId, serviceFamily: 'pest_control', reasonCode: 'price', cancelledOn: '2027-02-15',
    }, trx);
    expect(first).toMatchObject({ logged: true, payImpactCents: 0 });

    const second = await recordRouteCancelAudit({
      customerId: custId, cancellationCaseId: caseId, resolutionOutcome: 'declined',
      lastTechnicianId: techId, serviceFamily: 'pest_control', reasonCode: 'price', cancelledOn: '2027-02-15',
    }, trx);
    expect(second).toMatchObject({ logged: false, payImpactCents: 0 });

    const nullCase1 = await recordRouteCancelAudit({ customerId: custId, reasonCode: 'price', cancelledOn: '2027-02-16' }, trx);
    const nullCase2 = await recordRouteCancelAudit({ customerId: custId, reasonCode: 'service', cancelledOn: '2027-02-17' }, trx);
    expect(nullCase1.logged).toBe(true);
    expect(nullCase2.logged).toBe(true);

    // End-to-end committed openCancellationCase hook resolves matched completed visit <= effectiveOn (ignores later restart visits)
    const { openCancellationCase } = require('../services/cancellation-resolution');
    const laterTechId = randomUUID();
    await trx('technicians').insert({ id: laterTechId, name: 'Sample Later Tech', role: 'technician', employment_type: 'w2', employment_status: 'active', active: true });
    const [visitRow] = await trx('scheduled_services').insert({
      customer_id: custId, technician_id: techId, service_type: 'Quarterly Pest Control',
      scheduled_date: '2027-02-01', status: 'completed', completed_at: '2027-02-01T15:00:00Z',
    }).returning('id');
    await trx('scheduled_services').insert({
      customer_id: custId, technician_id: laterTechId, service_type: 'Quarterly Pest Control',
      scheduled_date: '2027-02-25', status: 'completed', completed_at: '2027-02-25T15:00:00Z',
    });
    const visitId = visitRow.id || visitRow;
    const opened = await openCancellationCase({
      customerId: custId,
      families: ['pest_control'],
      reasonCode: 'price',
      resolutionOutcome: 'declined',
      snapshot: { effectiveOn: '2027-02-18' },
      processed: true,
    }, trx);
    const auditRow = await trx('route_cancel_audit_log')
      .where({ cancellation_case_id: opened.id })
      .first('customer_id', 'last_technician_id', 'last_visit_id', 'service_family', 'pay_impact_cents',
        trx.raw("to_char(cancelled_on, 'YYYY-MM-DD') as cancelled_on_ymd"));
    expect(auditRow).toMatchObject({
      customer_id: custId,
      last_technician_id: techId,
      last_visit_id: visitId,
      service_family: 'pest_control',
      pay_impact_cents: 0,
      cancelled_on_ymd: '2027-02-18',
    });

    // DB CHECK constraint physically forbids any non-zero pay deduction on route_cancel_audit_log
    const sp = await trx.transaction();
    await expect(sp('route_cancel_audit_log').insert({
      customer_id: custId, cancelled_on: '2027-02-16', pay_impact_cents: -2500,
    })).rejects.toThrow(/route_cancel_audit_log_zero_pay_check/);
    await sp.rollback().catch(() => {});
  });
});
