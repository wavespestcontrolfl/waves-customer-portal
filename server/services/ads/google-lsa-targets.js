'use strict';

/**
 * Where the Local Services ad shows and for which services: read, check and change (owner 2026-12-30: "The agent should
 * have authority to change zip codes based on gaps we're trying to fill"). Used only by lsa-gap-fill.js.
 *
 * Google keeps both as campaign criteria: LOCATION (shown in, or excluded with `negative`) and LOCAL_SERVICE_ID. Neither
 * can be edited, so a change adds the new ones and removes the old ones in one call: all of it lands, or none of it. Google
 * itself refuses a change that would leave no place or no service. Budget, status, bids and hours are never sent.
 */
const { getCustomer } = require('./google-lsa');

const TYPE = { 7: 'LOCATION', 37: 'LOCAL_SERVICE_ID' };
const typeOf = (criterion) => TYPE[criterion.type] || criterion.type;
const idIn = (resourceName) => String(resourceName || '').split('/').pop();

function customer() {
  const client = getCustomer();
  if (!client) throw new Error('the Local Services account is not connected');
  return client;
}

/** The account's one Local Services campaign that is not removed. Two would make every number here a guess. */
async function onlyCampaign(client) {
  const rows = await client.query(`
    SELECT campaign.id, campaign.resource_name, campaign.status FROM campaign
    WHERE campaign.advertising_channel_type = 'LOCAL_SERVICES' AND campaign.status != 'REMOVED'`);
  if (rows.length !== 1) throw new Error(`the account has ${rows.length} Local Services campaigns, expected 1`);
  return rows[0].campaign;
}

/** Google's own names of the places: { '1015105': '34202, Postal Code' }. */
async function placeNames(client, geoIds) {
  if (!geoIds.length) return {};
  const rows = await client.query(`
    SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.target_type FROM geo_target_constant
    WHERE geo_target_constant.id IN (${geoIds.join(', ')})`);
  return Object.fromEntries(rows.map(({ geo_target_constant: g }) => [String(g.id), `${g.name}, ${g.target_type}`]));
}

/** Google's place id of each ZIP, asked with the Local Services account: the Search account may be off or broken. */
function placeIdsOf(zips) {
  return require('./google-ads').findPostalGeoTargets(zips, customer()); // here: it loads Google's large library
}

/** { campaign, places: [{ resource, geoId }], excluded: [geoId], services: [{ resource, id }], names }. Throws on a doubt. */
async function readTargets() {
  const client = customer();
  const campaign = await onlyCampaign(client);
  const rows = await client.query(`
    SELECT campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.negative,
      campaign_criterion.location.geo_target_constant, campaign_criterion.local_service_id.service_id
    FROM campaign_criterion
    WHERE campaign.id = ${campaign.id} AND campaign_criterion.type IN ('LOCATION', 'LOCAL_SERVICE_ID') AND campaign_criterion.status != 'REMOVED'`);
  const criteria = rows.map((r) => r.campaign_criterion);
  const locations = criteria.filter((c) => typeOf(c) === 'LOCATION')
    .map((c) => ({ resource: c.resource_name, geoId: idIn(c.location?.geo_target_constant), negative: c.negative === true }));
  const services = criteria.filter((c) => typeOf(c) === 'LOCAL_SERVICE_ID' && c.negative !== true)
    .map((c) => ({ resource: c.resource_name, id: c.local_service_id?.service_id }));
  if (locations.some((l) => !l.resource || !/^\d+$/.test(l.geoId)) || services.some((s) => !s.resource || !s.id)) {
    throw new Error('Google gave a place or a service with no id');
  }
  return {
    campaign: campaign.resource_name,
    places: locations.filter((l) => !l.negative).map(({ resource, geoId }) => ({ resource, geoId })),
    excluded: locations.filter((l) => l.negative).map((l) => l.geoId),
    services,
    names: await placeNames(client, locations.map((l) => l.geoId)),
  };
}

/** The operations that turn `current` into exactly these places and services. Pure. */
function changeOperations(current, { geoIds, services }) {
  const [wantPlaces, wantServices] = [new Set(geoIds), new Set(services)];
  const [havePlaces, haveServices] = [new Set(current.places.map((p) => p.geoId)), new Set(current.services.map((s) => s.id))];
  const create = (criterion) => ({ entity: 'campaign_criterion', operation: 'create', resource: { campaign: current.campaign, ...criterion } });
  const remove = ({ resource }) => ({ entity: 'campaign_criterion', operation: 'remove', resource });
  return [
    ...[...wantPlaces].filter((id) => !havePlaces.has(id)).map((id) => create({ negative: false, location: { geo_target_constant: `geoTargetConstants/${id}` } })),
    ...[...wantServices].filter((id) => !haveServices.has(id)).map((id) => create({ local_service_id: { service_id: id } })),
    ...current.places.filter((p) => !wantPlaces.has(p.geoId)).map(remove),
    ...current.services.filter((s) => !wantServices.has(s.id)).map(remove),
  ];
}

/** Sends the operations. `checkOnly`: Google checks them and changes nothing. Throws when Google refuses. */
async function sendChange(operations, { checkOnly }) {
  await customer().mutateResources(operations, { validate_only: checkOnly, partial_failure: false });
}

module.exports = { readTargets, placeIdsOf, changeOperations, sendChange };
