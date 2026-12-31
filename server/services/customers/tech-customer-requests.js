/**
 * The service requests a technician reads and finishes for a customer on their route (owner 2026-12-30: "the same screens we do,
 * but for their clients"). Left with the office: one with card details, one staff typed in, one about a home the technician does
 * not visit, and a move, which holds the new address (its card on the Property tab says what a technician may know). The office's
 * notes and who it is assigned to never leave the office.
 */
const db = require('../../models/db');
const scope = require('../technician-visit-scope');
const { isOfficeOnly } = require('../portal-inbox');
const { customerCodeRedactor } = require('../customer-code-redactor');
const { requestProperty, requestPropertyId } = require('../service-request-property');
const { OPEN_REQUEST_TERMINAL_STATUSES } = require('../estimate-add-service-request');
const { homesVisited, lockVisitedHome } = require('./tech-customer-home');

// Photos are read one request at a time, never with the list.
const LISTED = ['id', 'customer_id', 'category', 'urgency', 'status', 'created_at', 'subject', 'description', 'location_on_property', 'metadata'];
const open = (customerId) => db('service_requests').where({ customer_id: customerId }).whereNotIn('status', OPEN_REQUEST_TERMINAL_STATUSES);

function requestForTechnician(row, hide) {
  const property = requestProperty(row.metadata);
  return {
    id: row.id, customerId: row.customer_id, category: row.category, urgency: row.urgency, status: row.status, createdAt: row.created_at,
    subject: hide(row.subject), description: hide(row.description), locationOnProperty: hide(row.location_on_property),
    ...(property ? { property: { ...property, label: hide(property.label) } } : {}),
  };
}

// A visit outlives an archived customer, so that is asked too.
const isLiveOnRoute = async (req, customerId) => await scope.technicianServicesCustomer(req, customerId)
  && Boolean(await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id'));

// Which of these a technician may see. One that names no home is theirs when they visit every home.
async function theirs(req, customerId, rows) {
  const [{ visited, every }, officeOnly] = await Promise.all([
    homesVisited(req, customerId),
    Promise.all(rows.map(({ id }) => isOfficeOnly('request', id))),
  ]);
  const isTheirs = (home) => (home ? visited.some(({ id }) => id === home) : every);
  return rows.filter((row, i) => !officeOnly[i] && row.category !== 'moving' && isTheirs(requestPropertyId(row.metadata)));
}

// Open ones only. The page is cut after the office's own are taken out, so it is never empty while there is one to show.
async function requestsForTechnician(req, customerId, { limit, offset }) {
  if (!await isLiveOnRoute(req, customerId)) return null;
  const [hide, rows] = await Promise.all([
    customerCodeRedactor(db, customerId),
    open(customerId).select(LISTED).orderBy('created_at', 'desc').then((all) => theirs(req, customerId, all)),
  ]);
  return { requests: rows.slice(offset, offset + limit).map((row) => requestForTechnician(row, hide)), total: rows.length };
}

// One open request by its id, or null when it is not theirs to read or finish.
async function requestOnRoute(req, id) {
  const asked = await db('service_requests').where({ id }).first('customer_id');
  if (!asked || !await isLiveOnRoute(req, asked.customer_id)) return null;
  return (await theirs(req, asked.customer_id, await open(asked.customer_id).where({ id })))[0] || null;
}

// Inside a save: the customer, and the home the request is about, are still on their route, and stay so until it commits.
const lockRequestHome = (trx, req, request) => lockVisitedHome(trx, req, request.customer_id, requestPropertyId(request.metadata));

module.exports = { requestsForTechnician, requestOnRoute, lockRequestHome };
