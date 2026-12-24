'use strict';

const { person, onCustomer, row } = require('./common');

const twoHomes = async (cast) => {
  const s = await person(cast, 'Prop');
  s.second = await cast.property(s.customer.id, { label: 'rental', address_line1: '27 Sample Court', occupancy_type: 'rental_investment', relationship: 'rental_owned' });
  return s;
};
const second = (...columns) => row('customer_properties', (s) => s.second.id, ...columns);

module.exports = {
  add_customer_property: onCustomer('add their rental at 27 Sample Court', {
    seed: (cast) => person(cast, 'Prop'),
    input: (s) => ({ customer_id: s.customer.id, address_line1: '27 Sample Court', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236', label: 'rental', occupancy_type: 'rental_investment', relationship: 'rental_owned' }),
    read: (h, s) => h.db('customer_properties').where({ customer_id: s.customer.id, is_primary: false }).first('label', 'address_line1'),
    expect: () => ({ label: 'rental', address_line1: '27 Sample Court' }),
  }),
  update_customer_property: onCustomer('label the rental property lake house', {
    seed: twoHomes,
    input: (s) => ({ customer_id: s.customer.id, property_id: s.second.id, label: 'lake house' }),
    read: second('label'),
    expect: () => ({ label: 'lake house' }),
  }),
  set_primary_property: onCustomer('make 27 Sample Court the primary property', {
    seed: async (cast) => {
      const s = await person(cast, 'Prop');
      s.second = await cast.property(s.customer.id, { label: 'new home', address_line1: '27 Sample Court' });
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, property_id: s.second.id }),
    read: second('is_primary'),
    expect: () => ({ is_primary: true }),
  }),
  remove_customer_property: onCustomer('remove the property at 27 Sample Court', {
    seed: twoHomes,
    input: (s) => ({ customer_id: s.customer.id, property_id: s.second.id }),
    read: second('active'),
    expect: () => ({ active: false }),
  }),
  switch_appointment_property: onCustomer('move the next visit to 27 Sample Court', {
    seed: async (cast) => { const s = await twoHomes(cast); s.visit = await cast.visit(s.customer.id, { property_id: s.home.id }); return s; },
    input: (s) => ({ appointment_id: s.visit.id, property_id: s.second.id }),
    read: (h, s) => h.db('scheduled_services').where({ id: s.visit.id }).first('property_id'),
    expect: (s) => ({ property_id: s.second.id }),
  }),
  update_property_access: onCustomer('the side gate is on the left, garage code is 0000', {
    seed: (cast) => person(cast, 'Prop'),
    input: (s) => ({ customer_id: s.customer.id, garage_code: '0000', side_gate_access: 'left side' }),
    read: (h, s) => h.db('property_preferences').where({ customer_id: s.customer.id }).first('garage_code', 'side_gate_access'),
    expect: () => ({ garage_code: '0000', side_gate_access: 'left side' }),
  }),
  update_customer_irrigation: onCustomer('six zones, 20 minutes each, Monday and Thursday', {
    seed: (cast) => person(cast, 'Prop'),
    input: (s) => ({ customer_id: s.customer.id, property_id: s.home.id, zones: 6, run_minutes: 20 }),
    read: (h, s) => h.db('property_preferences').where({ customer_id: s.customer.id }).first('irrigation_zones'),
    expect: () => ({ irrigation_zones: 6 }),
  }),
};
