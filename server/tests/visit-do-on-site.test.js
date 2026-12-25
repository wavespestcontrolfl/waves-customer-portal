/**
 * "Do on site" (owner 2026-12-24): at most five short rows, only where a visit needs something, from what is already stored, and
 * never on a customer's screen.
 */
process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
const fs = require('node:fs');
const path = require('node:path');
const { doOnSiteRows } = require('../services/visit-do-on-site');
const { RENTER_VISIT_NOTE } = require('../services/call-renter-booking');

const said = (extraction, extra = {}) => ({ extraction, mayShow: () => true, ...extra });
const SMELL = { service_request: { pests_observed: [{ pest_type: 'rodents_rats', location_on_property: 'Strongest near the master bedroom, attic or wall' }] } };
const dead = (extra = {}) => ({ service_type: 'Dead Rodent Removal', estimated_price: null, notes: 'Booked via phone call.', ...extra });
const labels = (rows) => rows.map((row) => row.label);

test('a renter who booked a dead rodent visit: who approves, where, the price, what needs an OK, the photos', () => {
  const rows = doOnSiteRows(dead({ notes: `${RENTER_VISIT_NOTE} Booked via phone call.` }), said(SMELL));
  expect(rows).toEqual([
    { label: 'First', text: `A renter booked this. ${RENTER_VISIT_NOTE}`, replaces: RENTER_VISIT_NOTE },
    { label: 'Where', text: 'Strongest near the master bedroom, attic or wall' },
    { label: 'Price', text: 'None on this visit. Say it before starting: $199 easy reach, $299 attic. Inside a wall or ceiling is a quote.' },
    { label: 'Ask first', text: 'Do not open a wall or ceiling without a written OK.' },
    { label: 'Photos', text: 'What you find, and any openings rodents can use.' },
  ]);
});

test('the combined service says its own prices, and a visit booked under the old name still gets its rows', () => {
  expect(doOnSiteRows(dead({ service_type: 'Dead Rodent Removal & Sanitation' }), said(null))[0].text).toMatch(/\$594 easy reach, \$694 attic/);
  expect(labels(doOnSiteRows(dead({ service_type: 'Dead Rodent Removal & Odor Treatment' }), said(null)))).toEqual(['Price', 'Ask first', 'Photos']);
});

test('with new quotes turned off, a booked visit keeps every row and asks the office for the price', () => {
  process.env.GATE_DEAD_ANIMAL_REMOVAL = 'false';
  try {
    const rows = doOnSiteRows(dead(), said(SMELL));
    expect(labels(rows)).toEqual(['Where', 'Price', 'Ask first', 'Photos']);
    expect(rows[1].text).toBe('None on this visit. Get it from the office and say it before starting.');
  } finally { process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true'; }
});

test('a price on the visit, or a free recheck, shows no price row', () => {
  for (const estimated_price of ['299.00', '0.00']) expect(labels(doOnSiteRows(dead({ estimated_price }), said(null)))).toEqual(['Ask first', 'Photos']);
});

test('nothing on an ordinary visit, whatever the caller said about it', () => {
  expect(doOnSiteRows({ service_type: 'Quarterly Pest Control', estimated_price: null, notes: 'Booked via phone call.' }, said(SMELL))).toEqual([]);
});

test('a landlord who pays is named by role, never by name or phone, and one who only owns the home is not named', () => {
  const landlord = { role: 'landlord', first_name: 'Pat', phone_e164: '+19415550123', is_billing_party: true };
  const visit = { service_type: 'Quarterly Pest Control', estimated_price: '99.00' };
  expect(doOnSiteRows(visit, said({ secondary_contact: landlord }))).toEqual([{ label: 'Who pays', text: 'The landlord. Get their OK before any extra work.' }]);
  expect(doOnSiteRows(visit, said({ secondary_contacts: [{ ...landlord, is_billing_party: false }] }))).toEqual([]);
});

test('a place the screens refuse, or one the Why line already says, is left out', () => {
  expect(labels(doOnSiteRows(dead(), said(SMELL, { mayShow: () => false })))).not.toContain('Where');
  expect(labels(doOnSiteRows(dead(), said(SMELL, { why: 'Dead rat smell, strongest near the master bedroom, attic or wall.' })))).not.toContain('Where');
});

test('another pest on the same call never gives the place', () => {
  const ants = { pest_type: 'ants_general', location_on_property: 'Kitchen counter' };
  const where = (pests_observed) => doOnSiteRows(dead(), said({ service_request: { pests_observed } })).find((row) => row.label === 'Where')?.text;
  expect(where([ants, { pest_type: 'rodents_rats', location_on_property: 'Attic' }])).toBe('Attic');
  expect(where([ants, { location_on_property: 'Garage' }])).toBeUndefined();
});

test('only the staff brief reads it', () => {
  const root = path.join(__dirname, '..');
  const files = ['routes', 'services'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)));
  const naming = (word) => files.filter((f) => fs.readFileSync(path.join(root, f), 'utf8').includes(word)).sort();
  expect(naming('do_on_site')).toEqual(['services/visit-context.js']);
  expect(naming('visit-do-on-site')).toEqual(['services/visit-context.js']);
  expect(naming('customerWordsFacts')).toEqual(['services/previsit-brief.js', 'services/visit-context.js']);
  expect(fs.readFileSync(path.join(root, 'routes/schedule.js'), 'utf8')).not.toMatch(/previsit-brief|visit-context/);
});
