/**
 * The service requests a technician reads and finishes for a customer on their route (owner 2026-12-30: "the same screens we do,
 * but for their clients"), the ones the visit's own "Customer asked" shows (visit-customer-asked.js): what the customer asked on
 * the portal about a service or a visit. Left with the office: a call, a cancellation, billing, a move (it holds the new address),
 * what staff typed in, one with card details, and one about a home the technician does not visit. The office's
 * notes and who it is assigned to never leave the office.
 */
const db = require('../../models/db');
const scope = require('../technician-visit-scope');
const { isOfficeOnly } = require('../portal-inbox');
const { customerCodeRedactor } = require('../customer-code-redactor');
const { requestProperty } = require('../service-request-property');
const { writtenByCustomer, RESCHEDULE_SOURCE } = require('../visit-customer-asked');
const { OPEN_REQUEST_TERMINAL_STATUSES } = require('../estimate-add-service-request');
const { officeOnlyReason } = require('../reservice-office-only');
const { homesVisited, isAboutTheirs, lockVisitedHome } = require('./tech-customer-home');

// Said in the customer's own words under any heading. A service request that only mentions one of these stays with the office too.
const OFFICE_WORDS = /\bcancel|\b(?:stop|end|quit|pause)\w*\s+(?:\w+\s+){0,3}(?:services?|plan|treatments?|visits?|account|membership)\b|\b(?:moving|moved|relocat\w*|sold|selling)\b|\bnew\s+(?:address|owners?|home|house)\b|\b(?:pay|paid|paying|payments?|auto\s*-?pay|bill|bills|billed|billing|invoices?|charge[ds]?|refund\w*|credit|balance|owe[ds]?|receipts?)\b/i;

// Photos are read one request at a time, never with the list.
const LISTED = ['id', 'customer_id', 'category', 'urgency', 'status', 'created_at', 'subject', 'description', 'location_on_property', 'metadata', 'updated_at'];
const open = (customerId) => db('service_requests').where({ customer_id: customerId }).whereNotIn('status', OPEN_REQUEST_TERMINAL_STATUSES)
  .where((made) => made.where(writtenByCustomer).orWhere({ source: RESCHEDULE_SOURCE }));

function requestForTechnician(row, hide) {
  const property = requestProperty(row.metadata);
  return {
    id: row.id, customerId: row.customer_id, category: row.category, urgency: row.urgency, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    subject: hide(row.subject), description: hide(row.description), locationOnProperty: hide(row.location_on_property),
    ...(property ? { property: { ...property, label: hide(property.label) } } : {}),
  };
}

// A visit outlives an archived customer, so that is asked too.
const isLiveOnRoute = async (req, customerId) => await scope.technicianServicesCustomer(req, customerId)
  && Boolean(await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id'));

// Which of these a technician may see. One that names no home is theirs when there is only one.
async function theirs(req, customerId, rows) {
  const [homes, officeOnly] = await Promise.all([
    homesVisited(req, customerId),
    Promise.all(rows.map(({ id }) => isOfficeOnly('request', id))),
  ]);
  const forOffice = (words) => OFFICE_WORDS.test(words) || officeOnlyReason(words);
  return rows.filter((row, i) => !officeOnly[i] && !forOffice([row.subject, row.description].filter(Boolean).join('\n').normalize('NFKC')) && isAboutTheirs(homes, row.metadata));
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
const lockRequestHome = (trx, req, request) => lockVisitedHome(trx, req, request.customer_id, request.metadata);

module.exports = { requestsForTechnician, requestOnRoute, lockRequestHome };
