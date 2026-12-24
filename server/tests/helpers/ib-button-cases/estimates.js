'use strict';

const { person, onCustomer } = require('./common');
const { uuid } = require('../ib-workflow-fixtures');

const LINE = { service: 'pest_control', name: 'Quarterly Pest Control', visitsPerYear: 4, monthly: 39, annual: 468 };

/** A customer with one $39-a-month pest estimate. */
async function quoted(cast, over = {}) {
  const s = await person(cast, 'Quote', { pipeline_stage: 'active_customer' });
  const id = uuid();
  s.estimate = { id, customer_id: s.customer.id, property_id: s.home.id, status: 'draft', token: id.replace(/-/g, ''), customer_name: `${s.customer.first_name} ${s.customer.last_name}`, customer_phone: s.customer.phone,
    customer_email: s.customer.email, address: s.home.address_line1, monthly_total: 39, annual_total: 468, onetime_total: 0, estimate_data: JSON.stringify({ recurring: { services: [LINE] } }), ...over };
  await cast.db('estimates').insert(s.estimate);
  cast.onRetire((db) => db('estimates').where({ customer_id: s.customer.id }).del());
  return s;
}
const onEstimate = (words, rest) => onCustomer(`estimate: ${words}`, { seed: (cast) => quoted(cast), input: (s) => ({ estimate_identifier: s.estimate.id }), ...rest });
const theEstimate = (...columns) => (h, s) => h.db('estimates').where({ id: s.estimate.id }).first(...columns);

module.exports = {
  toggle_estimate_v2_view: onEstimate('use the new page', { input: (s) => ({ estimate_identifier: s.estimate.id, enabled: true }), seed: (cast) => quoted(cast, { use_v2_view: false }), read: theEstimate('use_v2_view'), expect: () => ({ use_v2_view: true }) }),
  toggle_show_one_time_option: onEstimate('offer the one-time price too', { input: (s) => ({ estimate_identifier: s.estimate.id, enabled: true }), read: theEstimate('show_one_time_option'), expect: () => ({ show_one_time_option: true }) }),
  set_estimate_presentation: onEstimate('call the pest line Home Shield', {
    input: (s) => ({ estimate_identifier: s.estimate.id, service: 'pest_control', display_name: 'Home Shield', reason: 'clearer name' }),
    read: async (h, s) => ({ shown: (await theEstimate('estimate_data')(h, s)).estimate_data.recurring.services[0].displayName || null }), expect: () => ({ shown: 'Home Shield' }),
  }),
};
