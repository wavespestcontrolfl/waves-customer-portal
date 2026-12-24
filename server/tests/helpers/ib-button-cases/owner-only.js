'use strict';

const { uuid } = require('../ib-workflow-fixtures');

/** The buttons only the owner presses. With `params`, the button goes through /execute and an explicit yes; with `input`, it is a card. */
const payouts = async (h) => ({ payouts: (await h.db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).select('status', 'amount', 'method')).map((p) => ({ status: p.status, amount: Number(p.amount), method: p.method })) });
const noPayout = async (cast) => { cast.onRetire(async (db) => { await db('stripe_payouts').where({ stripe_payout_id: 'po_test_new' }).del(); await db('stripe_payout_idempotency_attempts').where({ stripe_payout_id: 'po_test_new' }).del(); }); return {}; };
const payOut = (method) => ({ seed: noPayout, params: () => ({ amount: 250 }), stripe: () => [`payouts.create 25000 ${method}`], read: payouts, expect: () => ({ payouts: [{ status: 'pending', amount: 250, method }] }) });

module.exports = {
  request_standard_payout: payOut('standard'),
  request_instant_payout: payOut('instant'),
  send_payout: {
    ...payOut('standard'), params: undefined, ask: () => 'Send $250 to the bank', gates: ['GATE_IB_PAYOUTS'], input: () => ({ speed: 'standard', amount: 250 }),
  },
  cancel_payout: {
    ask: () => 'Stop the pending payout', gates: ['GATE_IB_PAYOUTS'], input: () => ({}), seed: async (cast) => { await noPayout(cast); await cast.db('stripe_payouts').insert({ stripe_payout_id: 'po_test_new', amount: 250, currency: 'usd', status: 'pending', method: 'standard' }); return {}; },
    stripe: () => ['payouts.cancel po_test_new'], read: payouts, expect: () => ({ payouts: [{ status: 'canceled', amount: 250, method: 'standard' }] }),
  },
  staff_login: {
    gates: ['GATE_IB_STAFF_LOGINS'],
    seed: async (cast) => {
      const id = uuid();
      const s = { staff: { id, name: `Fixture Staff ${id.slice(0, 8)}`, email: `${id}@staff.example.test`, role: 'technician', employment_status: 'active', active: true, auth_token_version: 1 }, next: `new.${id}@staff.example.test` };
      await cast.db('technicians').insert(s.staff);
      cast.onRetire((db) => db('technicians').where({ id }).del());
      return s;
    },
    ask: (s) => `Change the sign-in email for ${s.staff.name} to ${s.next}`, input: (s) => ({ action: 'change_email', staff_id: s.staff.id, email: s.next }),
    read: (h, s) => h.db('technicians').where({ id: s.staff.id }).first('email', 'active', 'role', 'auth_token_version'),
    expect: (s) => ({ email: s.next, active: true, role: 'technician', auth_token_version: 2 }),
  },
  cancel_pending_payout: {
    seed: async (cast) => { await noPayout(cast); await cast.db('stripe_payouts').insert({ stripe_payout_id: 'po_test_new', amount: 250, currency: 'usd', status: 'pending', method: 'standard' }); return {}; },
    params: () => ({ payout_id: 'po_test_new' }), stripe: () => ['payouts.cancel po_test_new'], read: payouts, expect: () => ({ payouts: [{ status: 'canceled', amount: 250, method: 'standard' }] }),
  },
  approve_seo_action: {
    seed: async (cast) => {
      const s = { action: { id: uuid(), url: 'https://fixture.example.invalid/page', issue_type: 'fixture', action_type: 'fixture', approval_status: 'pending', status: 'open' } };
      await cast.db('seo_actions').insert(s.action);
      cast.onRetire(async (db) => { await db('seo_decisions').where({ target_url: s.action.url }).del(); await db('seo_actions').where({ id: s.action.id }).del(); });
      return s;
    },
    params: (s) => ({ action_id: s.action.id }), read: (h, s) => h.db('seo_actions').where({ id: s.action.id }).first('approval_status'), expect: () => ({ approval_status: 'approved' }),
  },
  run_seo_pipeline: {
    // Queued for the worker: the run itself belongs to the pipeline's own tests.
    env: { SEO_PIPELINE_QUEUE_ONLY: 'true' },
    seed: async (cast) => { const s = { since: new Date() }; cast.onRetire((db) => db('seo_pipeline_runs').where('created_at', '>=', s.since).del()); return s; },
    params: () => ({ domain: 'wavespestcontrol.com' }), read: async (h, s) => ({ runs: await h.db('seo_pipeline_runs').where('created_at', '>=', s.since).select('domain', 'status') }),
    expect: () => ({ runs: [{ domain: 'wavespestcontrol.com', status: 'queued' }] }),
  },
};
