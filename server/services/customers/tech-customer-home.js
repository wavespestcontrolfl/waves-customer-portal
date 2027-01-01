/**
 * What a technician reads and writes about the home of a customer on their route (owner 2026-12-30), beside the office's own
 * routes in admin-customers.js. Access codes stay with the visit: the home note opens in full, and for writing, only while the
 * technician has a visit there (yesterday to tomorrow), the rule of GET / PUT /admin/schedule/:id/home-note.
 */
const db = require('../../models/db');
const scope = require('../technician-visit-scope');
const linkage = require('../estimate-property-linkage');
const { customerCodeRedactor } = require('../customer-code-redactor');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('../service-report/visit-property-scope');
const { accountProvesSinglePremises } = require('../reservice-property-scope');
const { requestPropertyId } = require('../service-request-property');
const { storedAddressMatches } = require('../visit-customer-asked');

const VISIT_COLUMNS = ['id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'property_id', 'source_estimate_id',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip'].map((name) => `scheduled_services.${name}`);

async function hasVisitWithCodes(conn, req, customerId, { lock = false } = {}) {
  const visitRows = scope.technicianCurrentVisitFilter(req, conn('scheduled_services').where({ customer_id: customerId })).select(VISIT_COLUMNS);
  if (lock) visitRows.forUpdate();
  const visits = (await visitRows).filter((visit) => scope.technicianMayReadVisitAccessCodes(req, visit));
  for (const visit of visits) {
    if (await scope.sameHomeForTechVisitPrefs(conn, req.technicianId, customerId, visit)) return true;
  }
  return false;
}

// The note as this technician may read it. A photo can show a gate code and cannot be blanked, so it goes with the codes.
async function homeNoteForTechnician(req, customerId, out) {
  if (await hasVisitWithCodes(db, req, customerId)) return out;
  const { photos: _withTheVisit, ...rest } = out;
  if (!rest.note) return { ...rest, editable: false };
  const prefs = await db('property_preferences').where({ customer_id: customerId }).first();
  const customer = await db('customers').where({ id: customerId }).first();
  const body = scope.redactFreeTextAccessCodes(rest.note.body, scope.collectStoredAccessCodes(prefs, customer))
    .replaceAll('[redacted]', '(shown from the day before your visit)');
  return { ...rest, editable: false, note: { ...rest.note, body } };
}

// Runs `work(trx, row)` when the caller may write this home's note. The customer is locked before the visit, as in a merge.
const writeHomeNote = (req, row, work) => db.transaction(async (trx) => {
  if (scope.isTechnicianRequest(req)) {
    await trx('customers').where({ id: row.customer_id }).whereNull('deleted_at').forShare().first('id');
    if (!await hasVisitWithCodes(trx, req, row.customer_id, { lock: true })) {
      return { status: 403, error: 'You can change this note from the day before your visit until it is done.', code: 'home_note_read_only' };
    }
  }
  return work(trx, row);
});

const HOME_FIELDS = ['id', 'label', 'is_primary', 'active', 'occupancy_type', 'relationship', 'address_line1', 'address_line2', 'city', 'state', 'zip',
  'reclaimed_water', 'reclaimed_water_source', 'reclaimed_water_checked_at', 'reclaimed_water_inherited'];

// Where the technician's current visits to this customer are. `lock` holds every one of them, so none can be given away before
// the write commits.
async function visitPlaces(req, customerId, conn, { lock = false } = {}) {
  const onRoute = scope.technicianCurrentVisitFilter(req, conn('scheduled_services').where({ customer_id: customerId })).select(VISIT_COLUMNS);
  if (lock) onRoute.forUpdate().noWait();
  const visits = await onRoute.catch(scope.visitBusy);
  return Promise.all(visits.map(async (visit) => ({ visitId: visit.id, ...await resolveVisitPropertyScope(visit, conn) })));
}
const isAt = (home, places) => {
  const key = linkage.normalizedStampedStreet(home.address_line1, home.address_line2, home.city, home.zip);
  return places.some((place) => sameResolvedProperty(place.key, key));
};

// The customer's main home, whose address the page already shows, and another one only when the technician has a visit there.
async function homesOnRoute(req, customerId, homes, conn = db, options = {}) {
  const places = await visitPlaces(req, customerId, conn, options);
  return homes.filter((home) => home.is_primary || isAt(home, places));
}

// The homes they visit, the main one by a visit too, and whether the customer provably has only one: what a request or a file is
// read by, which can say more than the page. A visit that names no home is at the main one.
async function homesVisited(req, customerId, conn = db, options = {}) {
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true });
  const places = await visitPlaces(req, customerId, conn, options);
  const unnamed = places.some((place) => !place.hasEvidence);
  const single = await accountProvesSinglePremises(conn, customerId);
  return { visited: homes.filter((home) => single || (home.is_primary && unnamed) || isAt(home, places)), single, visitIds: places.map(({ visitId }) => visitId) };
}

// Whether something is theirs: about a home they visit, still at the address it was filed for. One that names no home could be
// about any of them, so it is theirs only when there is one. One about an appointment holds no address, so the appointment must be theirs.
function isAboutTheirs({ visited, single, visitIds }, metadata) {
  if (metadata?.scheduledServiceId) return visitIds.includes(metadata.scheduledServiceId);
  const id = requestPropertyId(metadata);
  if (!id) return single;
  const home = visited.find((row) => row.id === id);
  return Boolean(home) && storedAddressMatches({ metadata }, { key: linkage.normalizedStampedStreet(home.address_line1, home.address_line2, home.city, home.zip) });
}

// The same inside a save or a send.
const lockVisitedHome = async (trx, req, customerId, metadata = null) => Boolean(await scope.lockOwnCustomer(trx, req, customerId))
  && isAboutTheirs(await homesVisited(req, customerId, trx, { lock: true }), metadata);

async function homesForTechnician(req, customerId, homes) {
  const hide = await customerCodeRedactor(db, customerId);
  return (await homesOnRoute(req, customerId, homes))
    .map((home) => ({ ...Object.fromEntries(HOME_FIELDS.map((field) => [field, home[field]])), label: hide(home.label) }));
}

module.exports = { homeNoteForTechnician, writeHomeNote, homesForTechnician, homesOnRoute, homesVisited, isAboutTheirs, lockVisitedHome };
