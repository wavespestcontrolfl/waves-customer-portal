'use strict';

const { person, onCustomer } = require('./common');
const { uuid, farWeekdayET, removeBillingRows } = require('../ib-workflow-fixtures');

// Wednesdays no other case's visits share, a quarter apart.
const DAY = (quarter = 0) => farWeekdayET(3, 30 + 13 * quarter);
const PAST = () => farWeekdayET(3, -60);
const CATALOG = 'Quarterly Pest Control Service';

/** The catalog's quarterly pest plan at $117 a visit, for this case only. */
async function catalogPlan(cast) {
  const plan = await cast.db('services').where({ name: CATALOG, is_active: true }).first('id', 'base_price');
  await cast.db('services').where({ id: plan.id }).update({ base_price: 117 });
  cast.onRetire((db) => db('services').where({ id: plan.id }).update({ base_price: plan.base_price }));
  return plan;
}
/** A customer on a quarterly pest plan at $117 a visit; `dates` are its visits, the first one its parent. */
async function planned(cast, dates, { customer = {}, visit = {} } = {}) {
  const s = await person(cast, 'Plan', { pipeline_stage: 'active_customer', billing_mode: 'per_application', latitude: 27.3364, longitude: -82.5307, ...customer });
  s.plan = await catalogPlan(cast);
  s.visits = [];
  for (const [i, date] of dates.entries()) {
    s.visits.push(await cast.visit(s.customer.id, {
      scheduled_date: date, window_start: '09:00', window_end: '10:00', property_id: s.home.id, service_id: s.plan.id, service_type: CATALOG, is_recurring: true, recurring_pattern: 'quarterly',
      recurring_ongoing: true, estimated_price: 117, primary_line_price: 117, create_invoice_on_complete: true, ...(i ? { recurring_parent_id: s.visits[0].id } : {}), ...visit,
    }));
  }
  cast.onRetire(async (db, failed) => {
    await db('annual_prepay_terms').where({ customer_id: s.customer.id }).del();
    await removeBillingRows(db, [s.customer.id], failed);
  });
  return s;
}
const statuses = async (h, s) => {
  const rows = await h.db('scheduled_services').where({ customer_id: s.customer.id }).orderBy('scheduled_date').select('status');
  return { visits: rows.map((r) => r.status) };
};

/** One technician's day with two stops, the far one first. */
async function routeDay(cast) {
  const id = uuid();
  const s = { tech: { id, name: `Route Tech ${id.slice(0, 6)}`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true } };
  await cast.db('technicians').insert(s.tech);
  cast.technicians.push(id);
  const stop = async (first, latitude, longitude, route_order) => {
    const p = await person(cast, first, { latitude, longitude });
    return cast.visit(p.customer.id, { scheduled_date: DAY(), window_start: null, window_end: null, time_window: null, window_display: null, property_id: p.home.id, technician_id: id, route_order });
  };
  s.stops = [await stop('Far', 27.10, -82.40, 1), await stop('Near', 27.41, -82.41, 2), await stop('Middle', 27.25, -82.45, 3)];
  return s;
}
const order = async (h, s) => ({ order: (await h.db('scheduled_services').whereIn('id', s.stops.map((v) => v.id)).orderBy('route_order').select('id')).map((v) => s.stops.findIndex((x) => x.id === v.id)) });
const routes = (words, input) => ({ seed: routeDay, context: 'schedule', page: () => ({ route: '/admin/schedule' }), ask: () => words, input, read: order, expect: () => ({ order: [1, 2, 0] }) });

module.exports = {
  optimize_tech_route: routes('Put that technician’s stops in the best order', (s) => ({ date: DAY(), technician_name: s.tech.name })),
  optimize_all_routes: routes('Put every route that day in the best order', () => ({ date: DAY() })),
  cancel_plan: onCustomer('cancel the whole plan now, it costs too much', {
    gates: ['GATE_CANCEL_FLOW_V2'], sends: 1, emails: 1, seed: (cast) => planned(cast, [DAY(), DAY(1)]),
    input: (s) => ({ customer_id: s.customer.id, effective_date: 'now', reason_code: 'price' }), read: statuses, expect: () => ({ visits: ['cancelled', 'cancelled'] }),
  }),
  book_plan_visits: onCustomer('restart the quarterly pest plan, first visit that Wednesday at 9', {
    gates: ['GATE_IB_BOOK_PLAN_VISITS'], seed: (cast) => planned(cast, [PAST()], { visit: { status: 'completed', recurring_ongoing: false } }),
    input: (s) => ({ customer_id: s.customer.id, service_type: CATALOG, scheduled_date: DAY(), time_window: '9:00 AM', visit_count: 4, send_texts: false }),
    read: statuses, expect: () => ({ visits: ['completed', 'pending', 'pending', 'pending', 'pending'] }),
  }),
  switch_visit_to_annual_prepay: onCustomer('switch them to annual prepay from the next visit', {
    gates: ['GATE_IB_PREPAY_SWITCH'], seed: (cast) => planned(cast, [DAY(), DAY(1), DAY(2), DAY(3)]),
    input: (s) => ({ appointment_id: s.visits[0].id }),
    read: async (h, s) => ({ terms: (await h.db('annual_prepay_terms').where({ customer_id: s.customer.id }).select('status')).map((t) => t.status) }), expect: () => ({ terms: ['payment_pending'] }),
  }),
  repair_closeout: onCustomer('finish what is left on the completed visit', {
    // A finished visit whose paid invoice never sent its receipt: the button queues it.
    seed: async (cast) => {
      const s = await planned(cast, [PAST()], { visit: { status: 'completed', completed_at: new Date() } });
      const [visit] = s.visits;
      const record = { id: uuid(), customer_id: s.customer.id, scheduled_service_id: visit.id, technician_id: null, service_date: visit.scheduled_date, service_type: CATALOG, status: 'completed' };
      await cast.db('service_records').insert(record);
      const id = uuid();
      s.invoice = { id, customer_id: s.customer.id, scheduled_service_id: visit.id, service_record_id: record.id, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'paid', sent_at: new Date(), paid_at: new Date(Date.now() - 3 * 86400000),
        subtotal: 117, total: 117, amount_paid: 117, due_date: visit.scheduled_date, service_type: CATALOG, title: 'Pest Control', line_items: JSON.stringify([{ description: 'Pest Control', quantity: 1, unit_price: 117, amount: 117 }]) };
      await cast.db('invoices').insert(s.invoice);
      cast.onRetire(async (db) => { await db('receipt_delivery_jobs').where({ invoice_id: id }).del(); await db('service_records').where({ id: record.id }).update({ status: 'completed' }); });
      return s;
    },
    input: (s) => ({ service_id: s.visits[0].id }),
    read: async (h, s) => ({ receipts: (await h.db('receipt_delivery_jobs').where({ invoice_id: s.invoice.id })).length }), expect: () => ({ receipts: 1 }),
  }),
};
