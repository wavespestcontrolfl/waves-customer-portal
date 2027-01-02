'use strict';
// Speed rule 3 (docs/speed-rules.md): a list reads its rows together. Every read the admin screens sent is sent again
// with MORE_ROWS more made-up rows of each kind in the database. A read that now makes about one more lookup per row fails.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { etDateString, addETDays } = require('../../../server/utils/datetime-et');

const MORE_ROWS = 40;
// Room for a second page of ids, or a question asked only once there is a row of that kind.
const ALLOWED_GROWTH = 12;
const AT_ONCE = 4;
const SERVICES = ['Quarterly Pest Control Service', 'Lawn Care', 'Mosquito Control'];
const PAST_STATUSES = ['completed', 'confirmed', 'on_site', 'completed'];

// From the Server-Timing header (server/middleware/admin-timing.js).
const lookupsIn = (header) => Number(/queries=(\d+)/.exec(header || '')?.[1] ?? NaN);

// Rows spread over the last month, today and the next month, so lists of finished, open and coming work all grow.
function madeUpRows(fixture, now = new Date()) {
  const rows = { customer_accounts: [], customers: [], estimates: [], scheduled_services: [], service_records: [], invoices: [], conversations: [], messages: [], leads: [] };
  for (let i = 0; i < MORE_ROWS; i += 1) {
    const [customerId, estimateId, doneId, conversationId] = Array.from({ length: 4 }, () => crypto.randomUUID());
    const email = `qa-row-${customerId.slice(0, 8)}@example.invalid`;
    const phone = `+1941555${String(2000 + i)}`;
    const person = { first_name: 'QA', last_name: `Row ${i}`, email, phone };
    const ago = new Date(now.getTime() - (i + 1) * 12 * 36e5);
    const visit = { customer_id: customerId, service_id: fixture.serviceId, service_type: SERVICES[i % 3], source_estimate_id: estimateId,
      technician_id: i % 4 ? fixture.technicianId : null, window_start: '09:00:00', window_end: '10:30:00', estimated_duration_minutes: 90, estimated_price: 80 + i };
    rows.customer_accounts.push({ id: customerId, first_name: 'QA', email, phone });
    rows.customers.push({ ...person, id: customerId, account_id: customerId, active: true, is_primary_profile: true, onboarding_complete: true,
      pipeline_stage: 'active_customer', address_line1: `${700 + i} Example Court`, city: 'Parrish', state: 'FL', zip: '34219',
      latitude: 27.58 + i / 1000, longitude: -82.42, property_type: 'residential' });
    rows.estimates.push({ id: estimateId, customer_id: customerId, status: ['draft', 'sent', 'viewed', 'accepted'][i % 4], token: crypto.randomBytes(32).toString('hex'),
      customer_name: `QA Row ${i}`, customer_email: email, customer_phone: phone, sent_at: ago, expires_at: addETDays(now, 20), category: 'RESIDENTIAL', monthly_total: 40, estimate_data: '{}' });
    rows.scheduled_services.push(
      { ...visit, id: doneId, status: PAST_STATUSES[i % 4], scheduled_date: etDateString(ago), completed_at: PAST_STATUSES[i % 4] === 'completed' ? ago : null },
      { ...visit, id: crypto.randomUUID(), status: 'confirmed', scheduled_date: etDateString(now), completed_at: null },
      { ...visit, id: crypto.randomUUID(), status: 'pending', scheduled_date: etDateString(addETDays(now, i % 28 + 1)), completed_at: null },
    );
    if (PAST_STATUSES[i % 4] === 'completed') {
      rows.service_records.push({ id: crypto.randomUUID(), customer_id: customerId, scheduled_service_id: doneId, service_date: etDateString(ago), service_type: visit.service_type, status: 'completed' });
    }
    // The finished visits keep no bill, so the lists of unbilled work grow too. The bills are for other work.
    rows.invoices.push({ id: crypto.randomUUID(), customer_id: customerId, token: crypto.randomBytes(32).toString('hex'), invoice_number: `QA-ROW-${customerId.slice(0, 8)}`,
      title: 'QA row', status: ['sent', 'overdue', 'paid', 'draft'][i % 4], due_date: etDateString(ago), subtotal: 50, total: 50, line_items: '[]' });
    // Half the texts come from a number no customer has.
    const from = i % 2 ? phone : `+1941556${String(2000 + i)}`;
    rows.conversations.push({ id: conversationId, channel: 'sms', contact_phone: from, our_endpoint_id: '+19415550199', customer_id: i % 2 ? customerId : null, unknown_contact: !(i % 2) });
    rows.messages.push({ id: crypto.randomUUID(), conversation_id: conversationId, channel: 'sms', direction: 'inbound', author_type: 'customer', body: 'Can you come a day later?', created_at: ago });
    rows.leads.push({ id: crypto.randomUUID(), first_name: 'QA', last_name: `Lead ${i}`, phone: `+1941557${String(2000 + i)}`, email: `qa-lead-${i}-${customerId.slice(0, 4)}@example.invalid`, status: 'new', first_contact_at: ago });
  }
  return rows;
}

// Each read is sent twice in a row and the second one counts. The server remembers some answers for a while (the bell's
// alerts for 30 seconds), and working one out again takes many lookups at once. Sent once, a read could be counted
// remembered before the rows were added and worked out again after, and look as if it had grown.
async function lookupsOf(addresses, baseUrl, token) {
  const found = {};
  const waiting = [...addresses];
  const ask = async (address) => {
    const response = await fetch(baseUrl + address, { headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' } }); // server/utils/route-cache.js
    await response.arrayBuffer();
    return response;
  };
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let address = waiting.shift(); address; address = waiting.shift()) {
      await ask(address);
      const response = await ask(address);
      const lookups = lookupsIn(response.headers.get('server-timing'));
      if (response.ok && Number.isFinite(lookups)) found[address] = lookups;
    }
  }));
  return found;
}

const routeOf = (address) => address.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\d{4}-\d\d-\d\d/g, ':param');

// { route: { before, after } } for the reads that grew with the rows, the worst address of each route.
function grewWithRows(before, after) {
  const grew = {};
  for (const [address, count] of Object.entries(after)) {
    const more = count - before[address];
    const route = routeOf(address);
    if (more > ALLOWED_GROWTH && more > (grew[route] ? grew[route].after - grew[route].before : 0)) grew[route] = { before: before[address], after: count };
  }
  return grew;
}

// A read that failed once the rows were there was not measured, so it cannot pass.
function problemsOf(before, after) {
  const lost = Object.keys(before).filter((address) => !(address in after)).map((address) => `${address}: no answer to measure with ${MORE_ROWS} more rows of each kind.`);
  return [...lost, ...Object.entries(grewWithRows(before, after)).map(([route, { before, after }]) => `${route}: ${before} lookups, ${after} with ${MORE_ROWS} more rows of each kind. Read the rows together.`)];
}

module.exports = {
  name: 'lists-do-not-look-up-row-by-row', MORE_ROWS, ALLOWED_GROWTH,
  madeUpRows, lookupsIn, lookupsOf, grewWithRows, problemsOf,
  async run({ db, fixture, baseUrl, adminToken, adminReads }) {
    const before = await lookupsOf(adminReads, baseUrl, adminToken);
    const added = Object.entries(madeUpRows(fixture));
    let after;
    try {
      for (const [table, rows] of added) await db(table).insert(rows);
      after = await lookupsOf(Object.keys(before), baseUrl, adminToken);
    } finally {
      for (const [table, rows] of added.reverse()) await db(table).whereIn('id', rows.map((row) => row.id)).del();
    }
    const read = Object.keys(before).length;
    assert.ok(read >= 60, `only ${read} reads were measured`);
    const problems = problemsOf(before, after);
    assert.equal(problems.length, 0, `Speed rule 3 (docs/speed-rules.md):\n${problems.join('\n')}`);
    return { readsMeasured: read };
  },
};
