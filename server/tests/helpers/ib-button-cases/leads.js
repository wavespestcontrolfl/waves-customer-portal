'use strict';

const { person, row, phone, nameOf, LAST } = require('./common');

const oneLead = async (cast, over = {}) => ({ lead: await cast.lead({ first_name: 'Leadone', last_name: LAST, phone: phone(Math.floor(Math.random() * 9000) + 1000), status: 'new', ...over }) });
const onLead = (words, rest) => ({ ask: (s) => `This lead, ${nameOf(s.lead)}: ${words}`, page: (s) => ({ leadId: s.lead.id, route: '/admin/pipeline' }), ...rest });
const leadRow = (...columns) => row('leads', (s) => s.lead.id, ...columns);

module.exports = {
  update_lead_contact: onLead('the last name is Buttonfixed', {
    seed: (cast) => oneLead(cast),
    input: (s) => ({ lead_id: s.lead.id, last_name: 'Buttonfixed' }),
    read: leadRow('last_name'),
    expect: () => ({ last_name: 'Buttonfixed' }),
  }),
  update_lead_status: onLead('mark as contacted', {
    seed: (cast) => oneLead(cast),
    input: (s) => ({ lead_id: s.lead.id, new_status: 'contacted' }),
    read: leadRow('status'),
    expect: () => ({ status: 'contacted' }),
  }),
  bulk_update_leads: {
    seed: (cast) => oneLead(cast, { updated_at: new Date(Date.now() - 14000 * 86400000) }),
    ask: () => 'Move all new leads older than 13000 days to unresponsive',
    input: () => ({ current_status: 'new', older_than_days: 13000, new_status: 'unresponsive', dry_run: false }),
    read: leadRow('status'),
    expect: () => ({ status: 'unresponsive' }),
  },
  convert_lead: {
    gates: ['GATE_IB_LEAD_CONVERT'],
    seed: async (cast) => ({ ...(await person(cast, 'Convert')), ...(await oneLead(cast)) }),
    ask: (s) => `Convert this lead to customer ${nameOf(s.customer)}`,
    page: (s) => ({ leadId: s.lead.id, customerId: s.customer.id, route: '/admin/pipeline' }),
    direct: true,
    input: (s) => ({ lead_id: s.lead.id, customer_id: s.customer.id }),
    read: leadRow('status', 'customer_id'),
    expect: (s) => ({ status: 'won', customer_id: s.customer.id }),
  },
};
