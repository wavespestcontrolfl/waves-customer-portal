'use strict';

const { phone, plusDaysET } = require('../ib-workflow-fixtures');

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

module.exports = { LAST, nameOf, person, onCustomer, row, phone, plusDaysET };
