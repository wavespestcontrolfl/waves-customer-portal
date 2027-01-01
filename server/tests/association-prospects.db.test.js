// The associations list through PostgreSQL: the weekly read's real code on made-up county and state answers, then the
// two lists. Every write runs in a transaction that is rolled back. Skips without DATABASE_URL (CI runs it).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  db.transaction = (...args) => mockPg.transaction(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knex = require('knex');
const { syncAssociations } = require('../services/prospects/association-sync');
const { listAssociations, managerAssociations } = require('../services/prospects/association-list');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;

const HEADER = '"Project Number","File Number","Condo Name","County","Street City State Zip","Units","Recorded Date","Primary Status","Secondary Status","Managing Entity Number","Managing Entity Name","Managing Entity Route","Managing Entity Street","Managing Entity City","Managing Entity State","Managing Entity Zip"';
const condo = (county, place, units, id, name, careOf = '', street = '100 SAMPLE PKWY') => ['P', 'F', `${name} PHASE`, county, place, units, '', '', '', id, name, careOf, street, 'SARASOTA', 'FL', '34202'].map((v) => `"${v}"`).join(',');
const CONDOS = [
  HEADER,
  condo('Sarasota', '1 BAY ST, VENICE, FL 34285', 40, 'M1', 'SAMPLE BAY CONDO ASSN INC', 'C/O SAMPLE MANAGEMENT'),
  condo('Sarasota', '2 BAY ST, VENICE, FL 34285', 60, 'M1', 'SAMPLE BAY CONDO ASSN INC', 'C/O SAMPLE MANAGEMENT'),
  condo('Charlotte', '3 GULF ST, PUNTA GORDA, FL 33950', 90, 'M2', 'FAR AWAY CONDO ASSN INC'),
  condo('Pinellas', '4 GULF ST, LARGO, FL 33770', 90, 'M3', 'OTHER COUNTY CONDO ASSN INC'),
  condo('Manatee', '5 DOCK ST, BRADENTON, FL 34205', 12, 'M4', 'SAMPLE SELF STORAGE CONDO ASSN INC'),
].join('\n');

const manatee = (id, name, plat, over = {}) => ({ PARID: id, PAR_OWNER_NAME1: name, PAR_MAIL_ADDR1: '100 SAMPLE PARKWAY STE 5', PAR_MAIL_CITY: 'SARASOTA', PAR_MAIL_STATE: 'FL', PAR_MAIL_POSTALCD: '34202', PAR_SUBDIV_NAME: plat, SITUS_POSTAL_CITY: 'PARRISH', ...over });
const sarasota = (id, name, subd) => ({ id, name1: name, name_add4: 'PO BOX 9', city: 'VENICE', state: 'FL', zip: '34285', subd, loccity: 'NORTH PORT' });
const charlotte = (id, name, legal) => ({ ACCOUNT: id, ownersname: name, mailingaddress: 'C/O LOCAL MANAGEMENT', mailingaddress2: '7 LOCAL RD', suite: 'STE 2', city: 'PORT CHARLOTTE', state: 'FL', zipcode: '33953', shortlegal: legal });
const OWNERS = {
  manatee: [
    manatee('1', 'SAMPLE OAKS HOMEOWNERS ASSOCIATION INC', 'OAKS PH 1'),
    // A long name runs on to the second line, so only that line says what it is.
    manatee('2', 'SAMPLE OAKS', 'OAKS PH 2', { PAR_OWNER_NAME2: 'HOME OWNERS ASSN INC' }),
    manatee('3', 'SAMPLE RANCH COMMUNITY DEVELOPMENT DISTRICT', 'RANCH'),
    manatee('4', 'DOE HOA', 'OAKS PH 1'),
    manatee('5', 'SAMPLE DUNES CONDOMINIUM ASSOCIATION INC', 'DUNES'),
  ],
  // Four associations own a lot in the same 900-home plat, so it is a town's, not theirs.
  sarasota: [...['A', 'B', 'C'].map((x) => sarasota(x, `SAMPLE ${x} PROPERTY OWNERS ASSN INC`, '0900')), { ...sarasota('D', 'SAMPLE D', '0900'), name_add2: 'PROPERTY OWNERS ASSN INC' }],
  charlotte: [charlotte('1', 'SAMPLE LAKE HOA INC', 'LAK 000 1'), charlotte('2', 'SAMPLE ISLES HOA INC', 'ISL 000 1')],
};
const PLATS = { manatee: { 'OAKS PH 1': 30, 'OAKS PH 2': 20, RANCH: 400 }, sarasota: { '0900': 900 } };
const ZIPS = { LAK: [{ zipcode: '60606', n: 9 }, { zipcode: '33953', n: 5 }], ISL: [{ zipcode: '33950', n: 8 }] };

function answers(owners = OWNERS) {
  return async (url, params) => {
    const county = /manatee/.test(url) ? 'manatee' : /scgov/.test(url) ? 'sarasota' : 'charlotte';
    if (params.resultOffset !== undefined) {
      // Like the county: only the fields asked about are searched.
      const asked = [...params.where.matchAll(/(\w+) LIKE '%(\w+)%'/g)];
      return { rows: owners[county].filter((row) => asked.some(([, field, word]) => String(row[field] || '').includes(word))), more: false };
    }
    if (county === 'charlotte') return { rows: ZIPS[params.where.match(/LIKE '(\w+) /)[1]], more: false };
    const field = params.groupByFieldsForStatistics;
    return { rows: params.where.includes('>') ? [] : Object.entries(PLATS[county]).map(([name, N]) => ({ [field]: name, N })), more: false };
  };
}
const sync = (over = {}) => syncAssociations({ ask: answers(), fetchText: async () => CONDOS, ...over });

describeDb('associations', () => {
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 1, max: 1 } }); });
  afterAll(() => database?.destroy());
  beforeEach(async () => {
    mockPg = await database.transaction();
    await mockPg('association_prospects').del();
    await mockPg('job_health').where({ job_name: 'association-prospect-sync' }).del();
  });
  afterEach(() => mockPg.rollback());

  const named = async (q) => (await listAssociations({ view: 'communities', q })).rows;

  it('keeps one row per community, with its homes, town and mail', async () => {
    expect(await sync()).toEqual({ rows: 8 });
    expect(await named('bay')).toEqual([expect.objectContaining({ kind: 'condo', homes: 100, city: 'Venice', careOf: 'SAMPLE MANAGEMENT' })]);
    expect(await named('oaks')).toEqual([expect.objectContaining({ kind: 'hoa', homes: 50, city: 'Parrish', county: 'Manatee' })]);
    expect(await named('ranch')).toEqual([expect.objectContaining({ kind: 'district', homes: 400 })]);
    expect(await named('lake')).toEqual([expect.objectContaining({ kind: 'hoa', homes: 14, city: 'Port Charlotte', careOf: 'LOCAL MANAGEMENT', mailAddress: '7 LOCAL RD STE 2, PORT CHARLOTTE, FL 33953' })]);
  });

  it('leaves out people, storage, other counties, places we do not serve, and a condo the state does not have', async () => {
    await sync();
    for (const gone of ['doe', 'storage', 'other county', 'far away', 'isles', 'dunes']) expect(await named(gone)).toEqual([]);
  });

  it('gives no home count from a large plat that many associations share', async () => {
    await sync();
    expect((await named('property owners')).map((row) => row.homes)).toEqual([null, null, null, null]);
  });

  it('lists the offices two or more communities share, and opens one', async () => {
    await sync();
    const { total, rows } = await listAssociations({ view: 'managers' });
    expect(total).toBe(2);
    expect(rows[0]).toMatchObject({ key: 'POBOX 9|34285', associations: 4, homes: null });
    expect(rows[1]).toMatchObject({ name: 'SAMPLE MANAGEMENT', associations: 3, homes: 550 });
    expect((await managerAssociations(rows[1].key)).map((row) => row.homes)).toEqual([400, 100, 50]);
    expect((await listAssociations({ view: 'managers', q: 'oaks' })).rows).toEqual([rows[1]]);
  });

  it('gives the next page what the first one left out', async () => {
    await mockPg('association_prospects').insert(Array.from({ length: 60 }, (_, i) => ({ kind: 'hoa', name: `SAMPLE ${i}`, county: 'Manatee', homes: i })));
    const [first, second] = [await listAssociations({ view: 'communities' }), await listAssociations({ view: 'communities', page: 2 })];
    expect([first.total, first.rows.length, second.rows.length]).toEqual([60, 50, 10]);
    expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(60);
  });

  it('reads a percent sign as text, not as any name', async () => {
    await sync();
    expect(await named('%')).toEqual([]);
  });

  it('keeps the old list when a county fails, comes back empty, or the list is far shorter', async () => {
    await sync();
    const broken = async (url, params) => { if (/scgov/.test(url)) throw new Error('county HTTP 500'); return answers()(url, params); };
    await expect(sync({ ask: broken })).rejects.toThrow('county HTTP 500');
    await expect(sync({ ask: answers({ ...OWNERS, charlotte: [] }) })).rejects.toThrow('a source came back empty');
    await expect(sync({ ask: answers({ ...OWNERS, sarasota: OWNERS.sarasota.slice(0, 1) }) })).rejects.toThrow('association list is short: 5 of 8');
    expect((await listAssociations({ view: 'communities' })).total).toBe(8);
  });

  it('a second good read replaces the list instead of adding to it', async () => {
    await sync();
    await sync();
    expect((await listAssociations({ view: 'communities' })).total).toBe(8);
  });

  it('says when the last good read was', async () => {
    expect((await listAssociations()).readAt).toBeNull();
    await mockPg('job_health').insert({ job_name: 'association-prospect-sync', last_success_at: new Date('2027-01-04T15:36:00Z') });
    expect((await listAssociations()).readAt).toBe('2027-01-04T15:36:00.000Z');
  });
});
