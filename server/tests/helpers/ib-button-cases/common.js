'use strict';

const { uuid, phone, plusDaysET } = require('../ib-workflow-fixtures');

const LAST = 'Buttonfixture';
const nameOf = (c) => `${c.first_name} ${c.last_name}`;

/** The case's customer with a primary property. */
async function person(cast, first, over = {}) {
  const customer = await cast.customer({ first_name: first, last_name: LAST, phone: phone(Math.floor(Math.random() * 9000) + 1000), ...over });
  const home = await cast.property(customer.id, { is_primary: true });
  return { customer, home };
}

/** Case defaults for a button on one customer's record. */
const onCustomer = (words, rest) => ({ ask: (s) => `For ${nameOf(s.customer)}: ${words}`, page: (s) => ({ customerId: s.customer.id }), ...rest });

const row = (table, id, ...columns) => (h, s) => h.db(table).where({ id: id(s) }).first(...columns);

const LINE = { service: 'pest_control', name: 'Quarterly Pest Control', visitsPerYear: 4, monthly: 39, annual: 468 };

/** A customer with one $39-a-month pest estimate. */
async function quoted(cast, over = {}) {
  const s = await person(cast, 'Quote', { pipeline_stage: 'active_customer' });
  const id = uuid();
  s.estimate = { id, customer_id: s.customer.id, property_id: s.home.id, status: 'draft', token: id.replace(/-/g, ''), customer_name: `${s.customer.first_name} ${s.customer.last_name}`, customer_phone: s.customer.phone,
    customer_email: s.customer.email, address: s.home.address_line1, monthly_total: 39, annual_total: 468, onetime_total: 0, estimate_data: JSON.stringify({ recurring: { services: [LINE] } }), ...over };
  await cast.db('estimates').insert(s.estimate);
  return s;
}

module.exports = { quoted, LAST, nameOf, person, onCustomer, row, phone, plusDaysET };
