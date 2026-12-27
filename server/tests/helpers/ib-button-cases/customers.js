'use strict';

const { person, onCustomer, row, phone, nameOf, LAST } = require('./common');
const { uuid } = require('../ib-workflow-fixtures');

const customerRow = (...columns) => row('customers', (s) => s.customer.id, ...columns);
const pair = async (cast) => {
  const s = await person(cast, 'Pairone');
  s.other = await cast.customer({ first_name: 'Pairtwo', last_name: LAST, address_line1: '80 Sample Court' });
  return s;
};
// The same person saved twice: one name, one phone.
const twice = async (cast) => {
  const s = await person(cast, 'Twice');
  s.other = await cast.customer({ first_name: 'Twice', last_name: LAST, phone: s.customer.phone });
  return s;
};
const aboutBoth = (words) => ({ ask: (s) => `${words}: ${nameOf(s.customer)} and ${nameOf(s.other)}`, page: (s) => ({ customerId: s.customer.id }), direct: true });
const familyOf = async (h, s) => {
  const rows = await h.db('multi_home_family_members').whereIn('customer_id', [s.customer.id, s.other.id]).select('family_id');
  return { linked: rows.length === 2 && rows[0].family_id === rows[1].family_id };
};

module.exports = {
  create_customer: {
    seed: async (cast) => {
      const s = { phone: phone(Math.floor(Math.random() * 9000) + 1000) };
      cast.onRetire((db) => db('customers').where({ phone: s.phone }).update({ deleted_at: new Date(), active: false }));
      return s;
    },
    ask: (s) => `Add a new customer, Newperson ${LAST}, phone ${s.phone}`,
    input: (s) => ({ first_name: 'Newperson', last_name: LAST, phone: s.phone }),
    read: (h, s) => h.db('customers').where({ phone: s.phone }).whereNull('deleted_at').first('first_name', 'last_name'),
    expect: () => ({ first_name: 'Newperson', last_name: LAST }),
  },
  update_customer: onCustomer('add a note: prefers mornings', {
    seed: (cast) => person(cast, 'Edit'),
    input: (s) => ({ customer_id: s.customer.id, updates: { notes: 'Prefers mornings' } }),
    read: customerRow('crm_notes'),
    expect: () => ({ crm_notes: 'Prefers mornings' }),
  }),
  // The words go under the note that is there; nothing is replaced.
  add_house_note: onCustomer('house note: the dog is friendly', {
    seed: async (cast) => {
      const s = await person(cast, 'Housenote');
      cast.onRetire((db) => db('home_notes').where({ customer_id: s.customer.id }).del());
      await cast.db('home_notes').insert({ customer_id: s.customer.id, body: 'Ring twice.', updated_by_type: 'admin' });
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, note: 'The dog is friendly' }),
    read: (h, s) => h.db('home_notes').where({ customer_id: s.customer.id }).first('body'),
    expect: () => ({ body: 'Ring twice.\nThe dog is friendly' }),
  }),
  remember_customer_decision: onCustomer('remember: hold his bills for now', {
    direct: true,
    seed: async (cast) => {
      const s = await person(cast, 'Decision');
      cast.onRetire((db) => db('customer_decisions').where({ customer_id: s.customer.id }).del());
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, action: 'no_charge', words: 'Hold his bills for now' }),
    read: (h, s) => h.db('customer_decisions').where({ customer_id: s.customer.id }).first('action', 'words', 'source'),
    expect: () => ({ action: 'no_charge', words: 'Hold his bills for now', source: 'bar' }),
  }),
  bulk_update_customers: {
    seed: pair, ...aboutBoth('Set the lead source to referral for both'),
    input: (s) => ({ customer_ids: [s.customer.id, s.other.id], updates: { lead_source: 'referral' } }),
    read: async (h, s) => (await h.db('customers').whereIn('id', [s.customer.id, s.other.id]).select('lead_source')).map((r) => r.lead_source),
    expect: () => ['referral', 'referral'],
  },
  set_customer_service_contact: onCustomer('add a tenant, Pat Example, 941 555 0142', {
    seed: (cast) => person(cast, 'Contact'),
    input: (s) => ({ customer_id: s.customer.id, action: 'add', name: 'Pat Example', phone: '9415550142', relationship: 'tenant' }),
    read: customerRow('service_contact_name'),
    expect: () => ({ service_contact_name: 'Pat Example' }),
  }),
  set_customer_bill_to: onCustomer('send their bills to a new payer, Example Property Group', {
    gates: ['GATE_IB_SET_BILL_TO'],
    seed: (cast) => person(cast, 'Payer'),
    input: (s) => ({ customer_id: s.customer.id, new_payer_name: 'Example Property Group', new_payer_email: 'ap@example.invalid' }),
    read: async (h, s) => { const c = await h.db('customers').where({ id: s.customer.id }).first('payer_id'); return { billed_to_payer: !!c.payer_id }; },
    expect: () => ({ billed_to_payer: true }),
  }),
  link_customer_family: {
    seed: pair, ...aboutBoth('Link these two as the same family'),
    input: (s) => ({ customer_id: s.customer.id, other_customer_id: s.other.id }),
    read: familyOf,
    expect: () => ({ linked: true }),
  },
  unlink_customer_family: onCustomer('take them out of the family', {
    seed: async (cast) => {
      const s = await pair(cast);
      const family = uuid();
      await cast.db('multi_home_family_members').insert([s.customer, s.other].map((c) => ({ customer_id: c.id, family_id: family })));
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id }), read: familyOf, expect: () => ({ linked: false }),
  }),
  merge_customers: {
    seed: twice, ...aboutBoth('Merge the second into the first'), gates: ['GATE_IB_MERGE_CUSTOMERS'],
    input: (s) => ({ winner_customer_id: s.customer.id, loser_customer_id: s.other.id }),
    read: async (h, s) => ({ archived: !!(await h.db('customers').where({ id: s.other.id }).first('deleted_at')).deleted_at }),
    expect: () => ({ archived: true }),
  },
  delete_duplicate_customer: onCustomer('delete this empty duplicate', {
    gates: ['GATE_IB_DELETE_CUSTOMER'],
    direct: true,
    // An empty stub, as an unknown caller creates it: a new lead with nothing on file.
    seed: async (cast) => {
      const s = await person(cast, 'Twice');
      s.other = await cast.customer({ first_name: 'Unknown', last_name: null, phone: s.customer.phone, email: null, address_line1: null, city: null, zip: null, pipeline_stage: 'new_lead' });
      return s;
    },
    input: (s) => ({ customer_id: s.other.id }),
    // Archived, never erased; the record it duplicates stays.
    read: async (h, s) => (await h.db('customers').whereIn('id', [s.other.id, s.customer.id]).orderBy('first_name').select('first_name', 'deleted_at')).map((c) => ({ name: c.first_name, archived: !!c.deleted_at })),
    expect: () => [{ name: 'Twice', archived: false }, { name: 'Unknown', archived: true }],
  }),
};
