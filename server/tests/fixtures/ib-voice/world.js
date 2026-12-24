'use strict';

// Made-up customers and visits for the spoken command test. "Now" is Monday 2026-12-21, 10:00 AM Eastern.
const NOW = new Date('2026-12-21T15:00:00Z');
const customers = [
  ['jane', 'Jane', 'Doe', '12 Oak St', 'Venice'],
  ['mary1', 'Mary', 'Smith', '4 Palm Ave', 'Sarasota'],
  ['mary2', 'Mary', 'Smith', '88 Lake Dr', 'Bradenton'],
  ['robert', 'Robert', 'Fielding', '7 Heron Way', 'Venice'],
  ['karen', 'Karen', 'Whitlock', '31 Pine Ct', 'Nokomis'],
  ['tom', 'Tom', 'Nguyen', '900 Bay Rd', 'Osprey'],
  ['alice', 'Alice', 'Brandt', '15 Gulf Ln', 'Parrish'],
  ['john', 'John', 'Carver', '3 Elm St', 'Venice'],
  ['jon', 'Jon', 'Carver', '62 River Rd', 'Ellenton'],
  ['denise', 'Denise', 'Okafor', '240 Sunset Blvd', 'Sarasota'],
].map(([id, first_name, last_name, address_line1, city]) => ({ id, first_name, last_name, address_line1, city, active: true }));

const visits = [
  ['jane-pest', 'jane', '2026-12-22', '09:00', 'Quarterly Pest Control Service'],
  ['jane-pest-2', 'jane', '2027-03-22', '09:00', 'Quarterly Pest Control Service'],
  ['mary1-pest', 'mary1', '2026-12-23', '10:00', 'Quarterly Pest Control Service'],
  ['mary2-pest', 'mary2', '2026-12-28', '11:00', 'Quarterly Pest Control Service'],
  ['robert-lawn', 'robert', '2026-12-23', '10:00', 'Bi-Monthly Lawn Care Service'],
  ['robert-pest', 'robert', '2026-12-30', '13:00', 'Quarterly Pest Control Service'],
  ['karen-mosquito', 'karen', '2026-12-24', '14:00', 'Seasonal Mosquito Control Service'],
  ['tom-pest', 'tom', '2026-12-22', '08:00', 'Quarterly Pest Control Service'],
  ['alice-lawn', 'alice', '2027-01-06', '11:00', 'Bi-Monthly Lawn Care Service'],
  ['john-pest', 'john', '2026-12-29', '15:00', 'Quarterly Pest Control Service'],
  ['jon-pest', 'jon', '2027-01-05', '09:00', 'Quarterly Pest Control Service'],
].map(([id, customer_id, date, time, service_type]) => ({ id, customer_id, date, time, service_type, property_id: null, technician_id: 'adam' }));

const nameOf = (id) => { const c = customers.find((x) => x.id === id); return `${c.first_name} ${c.last_name}`; };
/** screenOf('jane-pest') = that visit is open; screenOf('jane') = that customer; screenOf('') = nothing. */
function screenOf(id) {
  if (!id) return {};
  const visit = visits.find((v) => v.id === id);
  const customerId = visit?.customer_id || id;
  return { customerId, visitId: visit?.id || null, name: nameOf(customerId) };
}

// The owner's own route: three stops today (he is at the first), and on the other days every visit above.
const TECHNICIAN = 'adam';
const today = [
  ['Olivia', 'Park', '5 Reef Rd', 'Osprey', '08:00', 'Quarterly Pest Control Service'],
  ['Sam', 'Porter', '18 Cedar Ct', 'Nokomis', '14:00', 'Seasonal Mosquito Control Service'],
  ['Lena', 'Cruz', '77 Dune Way', 'Venice', '15:30', 'Bi-Monthly Lawn Care Service'],
].map(([first_name, last_name, address_line1, city, window_start, service_type], i) => ({ id: `today-${i}`, first_name, last_name, address_line1, city, window_start, service_type, date: '2026-12-21', here: i === 0 }));
const later = visits.map((v) => ({ ...customers.find((c) => c.id === v.customer_id), id: v.id, date: v.date, window_start: v.time, service_type: v.service_type, here: false }))
  .sort((a, b) => a.window_start.localeCompare(b.window_start));
const route = [...today, ...later];

const find = {
  dayStops: async (technicianId, date) => (technicianId === TECHNICIAN ? route.filter((s) => s.date === date) : []),
  allCustomers: async () => customers,
  comingVisits: async (customerId) => visits.filter((v) => v.customer_id === customerId),
  openVisits: async (customerId) => visits.filter((v) => v.customer_id === customerId),
};

module.exports = { NOW, TECHNICIAN, customers, visits, screenOf, find };
