'use strict';

/**
 * Weekly list of every condo association, HOA and community district in Manatee, Sarasota and Charlotte (owner
 * 2027-01-01, "get all the HOAs in there"). Free public files, no key, no AI, and it sends nothing to anyone.
 *
 *   Condos     the state's condo file (DBPR, Central Florida West): units, and who gets the association's mail.
 *   HOAs       no state list exists. An HOA nearly always owns its common land, so the three county parcel layers
 *              name it, with its mailing address. One that owns no land is not found.
 *   Districts  community development districts, which own the common land in many newer neighborhoods.
 *
 * Homes, for an HOA or district: the homes on the roll in the subdivisions where it owns land. An estimate: a master
 * association and a smaller one inside it count the same homes.
 *
 * The run replaces the list in one transaction, and only after every source was read: a source that fails, or a list
 * far shorter than the last, throws and leaves the old list. Logs carry counts only.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { titleCaseWords } = require('../../utils/address-normalizer');
const { zipToCity } = require('../../utils/zip-to-city');
const { runBoundedPool } = require('../../utils/bounded-pool');
const { isExcludedLocality, isExcludedZip } = require('../excluded-localities');
const { eachDbprCsvRow, defaultFetchText } = require('../commercial-suite-size/dbpr-food-license');
const { clean, kindOf, nameKey, mailKey } = require('./association-names');

const CONDO_FILE = 'https://www2.myfloridalicense.com/sto/file_download/extracts/Condo_CW.csv';
// Every name kindOf() takes as a community holds one of these (association-names.test.js checks it).
const OWNER_WORDS = ['OWNER', 'HOA', 'POA', 'ASSO', 'ASSN', 'ASSC', 'COMMUNITY'];
const PAGE = 1000;
const MAX_PAGES = 30;
// A plat this big is a town (Port Charlotte), not one community: an association owning a lot there tells us nothing.
const TOWN_PLAT_HOMES = 3000;
// A large plat that many associations own a lot in is a town too (North Port): its homes belong to none of them.
const SHARED_PLAT_HOMES = 500;
const SHARED_PLAT_OWNERS = 4;
const KEEP_SHARE = 0.8;

const COUNTIES = {
  Manatee: {
    url: 'https://gis.manateepao.gov/arcgis/rest/services/Website/WebLayers/MapServer/0/query',
    names: ['PAR_OWNER_NAME1', 'PAR_OWNER_NAME2'],
    id: 'PARID',
    fields: 'PARID,PAR_OWNER_NAME1,PAR_OWNER_NAME2,PAR_MAIL_ADDR1,PAR_MAIL_CITY,PAR_MAIL_STATE,PAR_MAIL_POSTALCD,PAR_SUBDIV_NAME,SITUS_POSTAL_CITY',
    plat: 'PAR_SUBDIV_NAME',
    homes: "CUR_DOR_LUC_CODE LIKE '01%'",
    parse: (a) => ({
      name: a.PAR_OWNER_NAME1, lines: [a.PAR_OWNER_NAME2], street: a.PAR_MAIL_ADDR1, mailCity: a.PAR_MAIL_CITY,
      state: a.PAR_MAIL_STATE, zip: a.PAR_MAIL_POSTALCD, plat: clean(a.PAR_SUBDIV_NAME), city: clean(a.SITUS_POSTAL_CITY),
    }),
  },
  Sarasota: {
    url: 'https://ags3.scgov.net/server/rest/services/Hosted/Parcels/FeatureServer/0/query',
    names: ['name1', 'name_add2'],
    id: 'id',
    fields: 'id,name1,name_add2,name_add3,name_add4,name_add5,city,state,zip,subd,loccity',
    plat: 'subd',
    homes: "stcd LIKE '01%'",
    parse: (a) => ({
      name: a.name1, lines: [a.name_add2, a.name_add3], street: [a.name_add4, a.name_add5].map(clean).filter(Boolean).join(' '), mailCity: a.city,
      state: a.state, zip: a.zip, plat: clean(a.subd).replace(/^0000$/, ''), city: clean(a.loccity),
    }),
  },
  // mailingaddress is the care-of line and mailingaddress2 the street. The layer has no town for a parcel. A plat is the first part of the short legal; its homes' ZIPs name the town.
  Charlotte: {
    url: 'https://agis.charlottecountyfl.gov/arcgis/rest/services/Essentials/CCGIS_Web_Layers2022/MapServer/17/query',
    names: ['ownersname', 'mailingaddress'],
    id: 'ACCOUNT',
    fields: 'ACCOUNT,ownersname,mailingaddress,suite,mailingaddress2,city,state,zipcode,shortlegal',
    parse: (a) => ({
      name: a.ownersname, lines: [a.mailingaddress], street: [a.mailingaddress2, a.suite].map(clean).filter(Boolean).join(' '), mailCity: a.city,
      state: a.state, zip: a.zipcode, plat: clean(a.shortlegal).split(' ')[0].replace(/^ZZZ$/, ''), city: '',
    }),
  },
};

const sql = (text) => String(text).replace(/'/g, "''");

async function askCounty(url, params) {
  const res = await fetch(`${url}?${new URLSearchParams({ f: 'json', returnGeometry: 'false', ...params })}`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`county HTTP ${res.status}`);
  const body = await res.json();
  if (body.error || !Array.isArray(body.features)) throw new Error('county query refused');
  return { rows: body.features.map((f) => f.attributes), more: Boolean(body.exceededTransferLimit) };
}

async function ownersOf(county, ask) {
  const byId = new Map();
  for (const word of OWNER_WORDS) {
    for (let page = 0, more = true; more; page += 1) {
      if (page === MAX_PAGES) throw new Error('county list did not end');
      const answer = await ask(county.url, {
        where: county.names.map((field) => `${field} LIKE '%${word}%'`).join(' OR '), outFields: county.fields, orderByFields: county.id,
        resultOffset: page * PAGE, resultRecordCount: PAGE,
      });
      for (const row of answer.rows) byId.set(row[county.id], county.parse(row));
      more = answer.more && answer.rows.length > 0;
    }
  }
  return [...byId.values()];
}

const countOf = (group) => JSON.stringify([{ statisticType: 'count', onStatisticField: group, outStatisticFieldName: 'n' }]);
const numberOf = (row) => Number(row.n ?? row.N) || 0;

// Homes per plat, Manatee and Sarasota: one grouped count, read on from the last name (the servers ignore an offset).
async function homesByPlat(county, ask) {
  const homes = new Map();
  for (let page = 0, last = null; page < MAX_PAGES; page += 1) {
    const { rows } = await ask(county.url, {
      where: last === null ? county.homes : `${county.homes} AND ${county.plat} > '${sql(last)}'`,
      groupByFieldsForStatistics: county.plat, orderByFields: county.plat, outStatistics: countOf(county.id),
    });
    const fresh = rows.filter((row) => row[county.plat] && !homes.has(clean(row[county.plat])));
    if (!fresh.length) return homes;
    for (const row of fresh) homes.set(clean(row[county.plat]), numberOf(row));
    last = fresh[fresh.length - 1][county.plat];
  }
  throw new Error('county plat list did not end');
}

// Charlotte: one count per plat that an association owns land in, by the homes' ZIP.
async function charlotteHomes(county, plats, ask) {
  const homes = new Map();
  const towns = new Map();
  await runBoundedPool(4, plats.map((plat) => async () => {
    const { rows } = await ask(county.url, {
      where: `shortlegal LIKE '${sql(plat)} %' AND usecode LIKE '01%'`, groupByFieldsForStatistics: 'zipcode', outStatistics: countOf(county.id),
    });
    homes.set(plat, rows.reduce((sum, row) => sum + numberOf(row), 0));
    // An owner can live anywhere; the local ZIP most of them use is the town.
    const local = rows.filter((row) => /^3(?:39|42)/.test(clean(row.zipcode))).sort((a, b) => numberOf(b) - numberOf(a))[0];
    if (local) towns.set(plat, clean(local.zipcode).slice(0, 5));
  }));
  return { homes, towns };
}

const mailText = (m) => [clean(m.street), clean(m.mailCity), [clean(m.state), clean(m.zip).slice(0, 5)].filter(Boolean).join(' ')].filter(Boolean).join(', ');

// The value seen most.
function most(values) {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// Plat -> how many associations own land in it.
function ownersPerPlat(groups) {
  const owners = new Map();
  for (const { parcels } of groups) for (const plat of new Set(parcels.map((p) => p.plat))) owners.set(plat, (owners.get(plat) || 0) + 1);
  return owners;
}

function homesIn(plats, homes, owners) {
  const isTown = (plat, n) => n >= TOWN_PLAT_HOMES || (n >= SHARED_PLAT_HOMES && owners.get(plat) >= SHARED_PLAT_OWNERS);
  return plats.reduce((sum, plat) => sum + (isTown(plat, homes.get(plat) || 0) ? 0 : homes.get(plat) || 0), 0) || null;
}

const CARE_OF = /^(?:C\/O|%)\s*:?\s*/i;

// "SAMPLE PROPERTY OWNERS" | "ASSOCIATION INC": the roll puts a long name on two lines. A later line can say "C/O Someone",
// who is the manager, or "ATTN Someone", who is not.
function ownerLines({ name, lines }) {
  const more = lines.map(clean);
  const careOf = more.find((line) => CARE_OF.test(line))?.replace(CARE_OF, '') || null;
  const second = more[0] && !CARE_OF.test(more[0]) && !/^ATTN/i.test(more[0]) ? more[0] : '';
  return { name: kindOf(name) ? clean(name) : clean(`${clean(name)} ${second}`), careOf };
}

// One row per association from a county's parcels. `homes` by plat; `towns` is Charlotte's ZIP by plat.
function groupOwners(countyName, parcels, { homes, towns = new Map() }) {
  const groups = new Map();
  for (const parcel of parcels) {
    const { name, careOf } = ownerLines(parcel);
    const kind = kindOf(name);
    if (!kind) continue;
    const key = nameKey(name);
    if (!groups.has(key)) groups.set(key, { kind, name, parcels: [] });
    groups.get(key).parcels.push({ ...parcel, careOf });
  }
  const owners = ownersPerPlat([...groups.values()]);
  return [...groups].map(([key, group]) => {
    const plats = [...new Set(group.parcels.map((p) => p.plat).filter(Boolean))];
    const zip = most(plats.map((plat) => towns.get(plat)));
    const mail = most(group.parcels.map((p) => p.street && mailKey(p)));
    const from = group.parcels.find((p) => mailKey(p) === mail) || group.parcels[0];
    return {
      key, kind: group.kind, name: group.name, county: countyName, zip,
      city: most(group.parcels.map((p) => p.city)) || (zip ? zipToCity(zip) : null),
      homes: homesIn(plats, homes, owners), care_of: most(group.parcels.map((p) => p.careOf)), mail_address: mailText(from) || null, mail_key: mail,
    };
  });
}

async function readCounty(countyName, ask) {
  const county = COUNTIES[countyName];
  const parcels = await ownersOf(county, ask);
  if (county.plat) return groupOwners(countyName, parcels, { homes: await homesByPlat(county, ask) });
  const plats = [...new Set(parcels.filter((p) => kindOf(ownerLines(p).name)).map((p) => p.plat).filter(Boolean))];
  return groupOwners(countyName, parcels, await charlotteHomes(county, plats, ask));
}

// "100 SAMPLE WAY, VENICE, FL 34285" ends in the town and ZIP.
function placeOf(address) {
  const [, city, zip] = clean(address).match(/([^,]+),\s*[A-Z]{2}\s+(\d{5})/i) || [];
  return { city: clean(city) || null, zip: zip || null };
}

// One row per managing entity: a large association is many condo filings.
async function readCondos(fetchText) {
  const groups = new Map();
  await eachDbprCsvRow(await fetchText(CONDO_FILE, 90000), (row) => {
    const county = Object.keys(COUNTIES).find((name) => name.toLowerCase() === clean(row.County).toLowerCase());
    const name = clean(row['Managing Entity Name']) || clean(row['Condo Name']);
    if (!county || !name) return;
    const id = clean(row['Managing Entity Number']) || name;
    if (!groups.has(id)) {
      const mail = { street: row['Managing Entity Street'], mailCity: row['Managing Entity City'], state: row['Managing Entity State'], zip: row['Managing Entity Zip'] };
      groups.set(id, {
        key: nameKey(name), kind: 'condo', name, county, ...placeOf(row['Street City State Zip']), homes: 0,
        care_of: clean(row['Managing Entity Route']).replace(/^C\/O\s*/i, '') || null, mail_address: mailText(mail) || null, mail_key: mailKey(mail),
      });
    }
    groups.get(id).homes += Number(row.Units) || 0;
  });
  return [...groups.values()].filter((row) => kindOf(`${row.name} ASSN`)).map((row) => ({ ...row, homes: row.homes || null }));
}

const served = (row) => !(row.city && isExcludedLocality(row.city)) && !(row.zip && isExcludedZip(row.zip));

// The state's file is the list of condos, so a condo on a county roll is already in it. An HOA-style name that the state
// has as a condo ("SAMPLE VILLAS ASSOCIATION") is dropped from the county side too.
function combine(condos, owners) {
  const known = new Set(condos.map((row) => `${row.key}|${row.county}`));
  const others = owners.filter((row) => row.kind !== 'condo' && !known.has(`${row.key}|${row.county}`));
  return [...condos, ...others].filter(served);
}

const fit = (value, max) => (value ? String(value).slice(0, max) : null);
const toRecord = (row) => ({
  kind: row.kind, name: fit(row.name, 250), county: row.county, city: fit(titleCaseWords(row.city), 80), homes: row.homes,
  care_of: fit(row.care_of, 200), mail_address: fit(row.mail_address, 250), mail_key: row.mail_key,
});

async function syncAssociations({ ask = askCounty, fetchText = defaultFetchText } = {}) {
  const [condos, ...counties] = await Promise.all([readCondos(fetchText), ...Object.keys(COUNTIES).map((name) => readCounty(name, ask))]);
  // Each source on its own: a whole county missing would hide in the total.
  if ([condos, ...counties].some((rows) => !rows.length)) throw new Error('a source came back empty');
  const rows = combine(condos, counties.flat());
  await db.transaction(async (trx) => {
    const before = Number((await trx('association_prospects').count('* as n').first()).n);
    if (rows.length < before * KEEP_SHARE) throw new Error(`association list is short: ${rows.length} of ${before}`);
    await trx('association_prospects').del();
    await trx.batchInsert('association_prospects', rows.map(toRecord), 500);
  });
  logger.info(`[association-sync] ${rows.length} associations`);
  return { rows: rows.length };
}

module.exports = { OWNER_WORDS, syncAssociations };
