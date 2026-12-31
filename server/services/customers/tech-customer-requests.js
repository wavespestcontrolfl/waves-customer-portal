/**
 * The service requests a technician reads and finishes for a customer on their route (owner 2026-12-30: "the same screens we do,
 * but for their clients"). Left with the office: one with card details, one staff typed in, and one about a home the technician
 * does not visit. The office's notes and who it is assigned to never leave the office.
 */
const db = require('../../models/db');
const scope = require('../technician-visit-scope');
const { isOfficeOnly } = require('../portal-inbox');
const { requestProperty } = require('../service-request-property');
const { homesOnRoute } = require('./tech-customer-home');

const FIELDS = ['id', 'customerId', 'category', 'subject', 'description', 'urgency', 'locationOnProperty', 'status', 'createdAt', 'property'];
const TEXTS = ['subject', 'description', 'locationOnProperty'];

async function requestsForTechnician(req, customerId, requests) {
  const [customer, preferences, homes, officeOnly] = await Promise.all([
    db('customers').where({ id: customerId }).first(),
    db('property_preferences').where({ customer_id: customerId }).first(),
    db('customer_properties').where({ customer_id: customerId }).then((rows) => homesOnRoute(req, customerId, rows)),
    Promise.all(requests.map(({ id }) => isOfficeOnly('request', id))),
  ]);
  const codes = scope.collectStoredAccessCodes(preferences, customer);
  const theirs = ({ property }) => !property?.id || homes.some((home) => home.id === property.id);
  return requests.filter((request, i) => !officeOnly[i] && theirs(request)).map((request) => Object.fromEntries(FIELDS
    .map((field) => [field, TEXTS.includes(field) ? scope.redactFreeTextAccessCodes(request[field], codes) : request[field]])));
}

// One request by its id, or null when it is not theirs to read or finish.
async function requestOnRoute(req, id) {
  const row = await db('service_requests').where({ id }).first();
  if (!row || !await scope.technicianServicesCustomer(req, row.customer_id)) return null;
  const [shown] = await requestsForTechnician(req, row.customer_id, [{ id: row.id, property: requestProperty(row.metadata) }]);
  return shown ? row : null;
}

module.exports = { requestsForTechnician, requestOnRoute };
