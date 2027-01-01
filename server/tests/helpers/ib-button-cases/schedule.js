'use strict';

const { person, onCustomer, plusDaysET } = require('./common');
const { STOCK_SKU_PREFIX, removeStockRows, uuid, todayET, farWeekdayET } = require('../ib-workflow-fixtures');

// A weekday no other suite's visits share.
const DAY = () => farWeekdayET(3, 9);
const LATER = () => farWeekdayET(4, 9);
// A quarterly plan keeps its weekday of the month, three calendar months on.
const threeMonthsAfter = (date) => { const { addETMonthsByWeekday, etDateString, parseETDateTime } = require('../../../utils/datetime-et'); return etDateString(addETMonthsByWeekday(parseETDateTime(`${date}T12:00`), 3)); };
const ymd = (value) => require('../../../utils/datetime-et').dateOnlyString(value);

async function tech(cast) {
  const id = uuid();
  const row = { id, name: `Synthetic Tech ${id.slice(0, 6)}`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true };
  await cast.db('technicians').insert(row);
  cast.technicians.push(id);
  return row;
}
async function booked(cast, over = {}) {
  const s = await person(cast, 'Visit', { latitude: 27.3364, longitude: -82.5307 });
  s.tech = await tech(cast);
  s.visit = await cast.visit(s.customer.id, { scheduled_date: DAY(), window_start: '09:00', window_end: '10:00', property_id: s.home.id, technician_id: s.tech.id, ...over });
  return s;
}
async function twoTechs(cast) {
  const s = await booked(cast);
  s.techB = await tech(cast);
  s.second = await person(cast, 'Visitb', { address_line1: '40 Example Grove', latitude: 27.4, longitude: -82.45 });
  s.visitB = await cast.visit(s.second.customer.id, { scheduled_date: DAY(), window_start: '11:00', window_end: '12:00', property_id: s.second.home.id, technician_id: s.techB.id });
  return s;
}
const visit = async (h, id) => {
  const v = await h.db('scheduled_services').where({ id }).first();
  return { date: ymd(v.scheduled_date), start: String(v.window_start).slice(0, 5), tech: v.technician_id, status: v.status, price: Number(v.estimated_price) };
};
const theVisit = (h, s) => visit(h, s.visit.id);
const linked = async (cast) => {
  const s = await booked(cast);
  s.lawn = await cast.visit(s.customer.id, { service_type: 'Lawn Care', scheduled_date: DAY(), window_start: '10:00', window_end: '11:00', property_id: s.home.id, technician_id: s.tech.id });
  return s;
};
const bothVisits = async (h, s) => [await visit(h, s.visit.id), await visit(h, s.lawn.id)];

module.exports = {
  assign_technician: onCustomer('give the next visit to the other tech', {
    seed: twoTechs,
    input: (s) => ({ service_ids: [s.visit.id], technician_name: s.techB.name }),
    read: theVisit,
    expect: (s) => ({ tech: s.techB.id }),
  }),
  move_stops_to_day: onCustomer('move the visit one day later, no text', {
    seed: (cast) => booked(cast),
    input: (s) => ({ service_ids: [s.visit.id], new_date: LATER(), notify_customers: false }),
    read: theVisit,
    expect: () => ({ date: LATER() }),
  }),
  swap_tech_assignments: {
    seed: twoTechs, page: () => ({ route: '/admin/schedule' }), context: 'schedule',
    ask: (s) => `Swap the routes of ${s.tech.name} and ${s.techB.name} on ${DAY()}`,
    input: (s) => ({ date: DAY(), tech_a_name: s.tech.name, tech_b_name: s.techB.name }),
    read: async (h, s) => ({ a: (await visit(h, s.visit.id)).tech, b: (await visit(h, s.visitB.id)).tech }),
    expect: (s) => ({ a: s.techB.id, b: s.tech.id }),
  },
  create_appointment: onCustomer('book a one-time pest visit in the morning', {
    sends: 1,
    seed: async (cast) => {
      const s = await person(cast, 'Book', { latitude: 27.3364, longitude: -82.5307 });
      await cast.oneTimePestService(149);
      await cast.db('notification_prefs').insert({ customer_id: s.customer.id, appointment_confirmation_channel: 'sms', appointment_confirmation_channel_explicit: true }).onConflict('customer_id').merge();
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, scheduled_date: DAY(), service_type: 'One-Time Pest Control Service', time_window: '9:00 AM' }),
    read: async (h, s) => (await h.db('scheduled_services').where({ customer_id: s.customer.id })).map((v) => ({ date: ymd(v.scheduled_date), price: Number(v.estimated_price) })),
    expect: () => [{ date: DAY(), price: 149 }],
  }),
  'create_appointment (nobody named)': onCustomer('book a one-time pest visit at 9', {
    gates: ['GATE_UNASSIGNED_VISIT_GUARD', 'GATE_MULTI_TECH_CONFIRM'],
    sends: 1,
    seed: async (cast) => {
      const s = await person(cast, 'Auto', { latitude: 27.3364, longitude: -82.5307 });
      s.tech = await tech(cast);
      await cast.oneTimePestService(149);
      await cast.db('notification_prefs').insert({ customer_id: s.customer.id, appointment_confirmation_channel: 'sms', appointment_confirmation_channel_explicit: true }).onConflict('customer_id').merge();
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, scheduled_date: DAY(), service_type: 'One-Time Pest Control Service', time_window: '9:00 AM' }),
    read: async (h, s) => (await h.db('scheduled_services').where({ customer_id: s.customer.id })).map((v) => ({ date: ymd(v.scheduled_date), assigned: Boolean(v.technician_id) })),
    expect: () => [{ date: DAY(), assigned: true }],
  }),
  reschedule_appointment: onCustomer('move the visit one day later at 1 PM', {
    seed: (cast) => booked(cast),
    input: (s) => ({ appointment_id: s.visit.id, new_date: LATER(), new_time_window: '1:00 PM' }),
    read: theVisit,
    expect: () => ({ date: LATER(), start: '13:00' }),
  }),
  'reschedule_appointment (whole plan)': onCustomer('move the plan one day later at 1 PM', {
    gates: ['GATE_ADMIN_COLLECTIVE_MOVE', 'GATE_IB_SERIES_MOVE'],
    seed: async (cast) => {
      const plan = { is_recurring: true, recurring_pattern: 'quarterly' };
      const s = await booked(cast, plan);
      s.next = await cast.visit(s.customer.id, { ...plan, recurring_parent_id: s.visit.id, scheduled_date: farWeekdayET(3, 22), window_start: '09:00', window_end: '10:00', property_id: s.home.id, technician_id: s.tech.id });
      return s;
    },
    input: (s) => ({ appointment_id: s.visit.id, new_date: LATER(), new_time_window: '1:00 PM' }),
    read: async (h, s) => [await visit(h, s.visit.id), await visit(h, s.next.id)],
    expect: () => [{ date: LATER(), start: '13:00' }, { date: threeMonthsAfter(LATER()) }],
  }),
  cancel_appointment: onCustomer('cancel the visit, no text', {
    gates: ['GATE_IB_CANCEL_APPOINTMENT', 'GATE_IB_CANCEL_WITH_EFFECTS'],
    seed: (cast) => booked(cast),
    input: (s) => ({ appointment_id: s.visit.id, reason: 'Customer asked', notify_customer: false }),
    read: theVisit,
    expect: () => ({ status: 'cancelled' }),
  }),
  // Asked as the answer button says it, by the office login: a tap is a new request.
  change_linked_visits: onCustomer('', {
    ask: (s) => `Both visits for ${s.customer.first_name} ${s.customer.last_name}`, actor: 'admin', page: () => ({}),
    gates: ['GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE'], seed: linked,
    input: (s) => ({ appointment_id: s.visit.id, action: 'move', new_date: LATER() }),
    read: bothVisits,
    expect: () => [{ date: LATER(), start: '09:00' }, { date: LATER(), start: '10:00' }],
  }),
  'reschedule_appointment (one of two linked visits)': onCustomer('move only the pest visit one day later', {
    gates: ['GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE'], seed: linked,
    input: (s) => ({ appointment_id: s.visit.id, new_date: LATER(), only_this_one: true }),
    card: [/The linked Lawn Care at 10:00 AM stays where it is/],
    read: bothVisits,
    expect: () => [{ date: LATER() }, { date: DAY() }],
  }),
  'change_linked_visits (cancel)': onCustomer('cancel both, no text', {
    gates: ['GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE', 'GATE_IB_CANCEL_APPOINTMENT'], seed: linked,
    input: (s) => ({ appointment_id: s.visit.id, action: 'cancel', text_customer: false }),
    read: bothVisits,
    expect: () => [{ status: 'cancelled' }, { status: 'cancelled' }],
  }),
  quick_move: onCustomer('it is raining, move today to tomorrow at 1 PM', {
    gates: ['GATE_IB_QUICK_MOVE'],
    seed: (cast) => booked(cast, { scheduled_date: todayET() }),
    input: (s) => ({ appointment_id: s.visit.id, reason: 'weather_rain', new_date: plusDaysET(1), time: '1:00 PM' }),
    read: theVisit,
    expect: () => ({ date: plusDaysET(1), start: '13:00' }),
  }),
  mark_en_route: onCustomer('mark the visit En route', {
    gates: ['GATE_IB_EN_ROUTE'], sends: 1,
    seed: async (cast) => {
      const s = await booked(cast, { scheduled_date: todayET() });
      await cast.db('notification_prefs').insert({ customer_id: s.customer.id, tech_en_route: true, sms_enabled: true }).onConflict('customer_id').merge();
      return s;
    },
    input: (s) => ({ appointment_id: s.visit.id }),
    read: (h, s) => h.db('scheduled_services').where({ id: s.visit.id }).first('status', 'track_state'),
    expect: () => ({ status: 'en_route', track_state: 'en_route' }),
  }),
  complete_visit: onCustomer('complete the re-service: 4 oz of the barrier product, perimeter spray outside', {
    gates: ['GATE_IB_COMPLETE_VISIT'], sends: 1,
    seed: async (cast) => {
      const service = await cast.db('services').where({ service_key: 'pest_re_service' }).first('id', 'name');
      const s = await booked(cast, { scheduled_date: todayET(), service_id: service.id, service_type: service.name, is_callback: true, estimated_price: null });
      const id = uuid();
      s.product = { id, name: `Synthetic Barrier ${id.slice(0, 6)}`, category: 'insecticide', sku: `${STOCK_SKU_PREFIX}${id.slice(0, 8)}`, formulation: 'SC', inventory_unit: 'fl_oz', inventory_on_hand: 50, active: true, tech_selectable: true };
      await cast.db('products_catalog').insert(s.product);
      cast.productIds.push(id);
      cast.onRetire((db, failed) => removeStockRows(db, [id], failed));
      cast.onRetire((db) => db('property_application_history').where({ product_id: id }).del());
      return s;
    },
    input: (s) => ({ appointment_id: s.visit.id, products: [{ name: s.product.name, amount: 4, unit: 'oz', method: 'perimeter_spray' }], areas: ['Outside'], report: 'Treated the outside of the home for ants.' }),
    read: async (h, s) => ({
      status: (await theVisit(h, s)).status,
      stock: Number((await h.db('products_catalog').where({ id: s.product.id }).first('inventory_on_hand')).inventory_on_hand),
      invoices: (await h.db('invoices').where({ customer_id: s.customer.id })).length,
    }),
    expect: () => ({ status: 'completed', stock: 46, invoices: 0 }),
  }),
  label_visit_photo: onCustomer('that photo is termite tubes on the garage wall', {
    gates: ['GATE_IB_LABEL_PHOTO'],
    seed: async (cast) => {
      const s = await booked(cast);
      s.photo = uuid();
      await cast.db('scheduled_service_photo_staging').insert({ id: s.photo, scheduled_service_id: s.visit.id, technician_id: s.tech.id, photo_type: 'progress', s3_key: `synthetic/${s.photo}.jpg`, image_sha256: 'a'.repeat(64), captured_at: new Date() });
      cast.onRetire((db) => db('scheduled_service_photo_staging').where({ id: s.photo }).del());
      return s;
    },
    input: (s) => ({ appointment_id: s.visit.id, label: 'Termite tubes on the garage wall', photo_type: 'issue' }),
    read: (h, s) => h.db('scheduled_service_photo_staging').where({ id: s.photo }).first('caption', 'photo_type'),
    expect: () => ({ caption: 'Termite tubes on the garage wall', photo_type: 'issue' }),
  }),
  split_visit: onCustomer('separate the lawn service from the pest visit', {
    gates: ['GATE_IB_SPLIT_VISIT'],
    seed: async (cast) => {
      const s = await booked(cast);
      s.stop = await cast.visitGroup(s.customer.id, { scheduled_date: DAY() });
      s.lawn = await cast.visit(s.customer.id, { scheduled_date: DAY(), window_start: '09:00', window_end: '10:00', service_type: 'Lawn Care', property_id: s.home.id, technician_id: s.tech.id });
      await cast.db('scheduled_services').whereIn('id', [s.visit.id, s.lawn.id]).update({ visit_id: s.stop.id });
      return s;
    },
    input: (s) => ({ appointment_id: s.lawn.id }),
    read: async (h, s) => ({ shared: Number((await h.db('scheduled_services').where({ visit_id: s.stop.id }).count('id as n').first()).n), stop: (await h.db('service_visits').where({ id: s.stop.id }).first()).status }),
    expect: () => ({ shared: 0, stop: 'dissolved' }),
  }),
  add_visit_service: onCustomer('add a nest removal for $95 to the next pest visit', {
    gates: ['GATE_IB_ADD_VISIT_SERVICE'],
    seed: async (cast) => {
      const s = await booked(cast, { primary_line_price: 149, create_invoice_on_complete: true });
      s.extra = await cast.db('services').where({ is_active: true, pricing_type: 'variable', billing_type: 'one_time' }).whereNot('service_key', 'like', 'area_addon%').whereNotIn('service_key', ['mosquito_misting_refill', ...require('../../../services/package-followup-booking').PACKAGE_FOLLOWUP_SERVICE_KEYS]).orderBy('service_key').first();
      return s;
    },
    input: (s) => ({ appointment_id: s.visit.id, service_id: s.extra.id, price: 95 }),
    card: [/Visit total: \$149\.00 → \$244\.00, before any tax/, /Nothing is sent, charged or billed now/],
    read: async (h, s) => ({ price: (await theVisit(h, s)).price, lines: (await h.db('scheduled_service_addons').where({ scheduled_service_id: s.visit.id })).map((a) => `${a.service_id === s.extra.id}:${Number(a.estimated_price)}:${a.recurring_pattern}`).join() }),
    expect: () => ({ price: 244, lines: 'true:95:one_time' }),
  }),
  reprice_future_visits: onCustomer('make the pest visits $159 from now on', {
    gates: ['GATE_IB_REPRICE_VISITS'],
    seed: (cast) => booked(cast),
    input: (s) => ({ customer_id: s.customer.id, service: 'pest', new_price: 159 }),
    read: theVisit,
    expect: () => ({ price: 159 }),
  }),
};
