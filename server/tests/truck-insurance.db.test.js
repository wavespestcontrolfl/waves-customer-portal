// The insurance card of the signed-in person's own truck, on real Postgres: never another truck's, another kind of file or an
// archived one. Only the signing is a stand-in, so the key of the file that was opened can be read.
const SKIP = !process.env.DATABASE_URL;
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async (_client, command, { expiresIn }) => `https://signed/${command.input.Key}?${expiresIn}`) }));
jest.mock('../config', () => ({ ...jest.requireActual('../config'), s3: { region: 'us-east-1', bucket: 'test-bucket', accessKeyId: 'x', secretAccessKey: 'x' } }));

(SKIP ? describe.skip : describe)('truck insurance card (real PG)', () => {
  const db = require('../models/db');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const { etDateString } = require('../utils/datetime-et');
  const { insuranceCardFor } = require('../services/truck-insurance');
  let tech;
  let other;
  let truck;
  let otherTruck;

  const file = (fields) => db('company_documents').insert({ title: 'Sample card', category: 'insurance', file_name: 'card.pdf', file_type: 'pdf', s3_key: 'own', equipment_id: truck.id, ...fields }).returning('*').then(([row]) => row);
  const opened = async (technicianId = tech.id) => (await insuranceCardFor(technicianId)).card;

  beforeAll(async () => {
    [tech, other] = await db('technicians').insert([{ name: 'Insurance Test One' }, { name: 'Insurance Test Two' }]).returning('*');
    [truck, otherTruck] = await db('equipment').insert([
      { name: 'Insurance test van 1', category: 'vehicle', status: 'active', assigned_to: tech.id },
      { name: 'Insurance test van 2', category: 'vehicle', status: 'active', assigned_to: other.id },
    ]).returning('*');
  });
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => db('company_documents').where({ title: 'Sample card' }).del());
  afterAll(async () => {
    await db('equipment').whereIn('id', [truck.id, otherTruck.id]).del();
    await db('technicians').whereIn('id', [tech.id, other.id]).del();
    await db.destroy();
  });

  test('another truck\'s card never opens', async () => {
    await file({ equipment_id: otherTruck.id, s3_key: 'other-truck' });
    expect(await opened()).toBeNull();
    expect((await opened(other.id)).url).toContain('other-truck');
  });

  test('a card that is on no truck never opens', async () => {
    await file({ equipment_id: null });
    expect(await opened()).toBeNull();
  });

  test('another kind of file never opens, even one tied to the truck', async () => {
    for (const category of ['hr', 'w4', 'license', 'vehicle']) await file({ category });
    expect(await opened()).toBeNull();
  });

  test('an archived card never opens', async () => {
    await file({ is_archived: true });
    expect(await opened()).toBeNull();
  });

  test('the newest card opens, in the browser, for five minutes, and nothing keeps it', async () => {
    await file({ s3_key: 'older', created_at: '2026-01-01T12:00:00Z' });
    const newest = await file({ s3_key: 'newest', created_at: '2026-06-01T12:00:00Z', expiration_date: '2099-01-31' });
    expect(await insuranceCardFor(tech.id)).toEqual({
      truck: { id: truck.id, name: 'Insurance test van 1' },
      card: { id: newest.id, url: 'https://signed/newest?300', picture: false, expires: '2099-01-31', expired: false },
    });
    expect(getSignedUrl.mock.calls[0][1].input).toMatchObject({ ResponseContentDisposition: 'inline; filename="card.pdf"', ResponseCacheControl: 'private, no-store' });
  });

  test('a card is good through its last day, and a picture is known as one', async () => {
    const card = await file({ expiration_date: etDateString(), file_type: 'jpg' });
    expect(await opened()).toMatchObject({ expired: false, picture: true });
    await db('company_documents').where({ id: card.id }).update({ expiration_date: '2020-01-31' });
    expect(await opened()).toMatchObject({ expired: true, expires: '2020-01-31' });
  });

  test('a login without a truck gets no card', async () => {
    await file({});
    expect(await insuranceCardFor(otherTruck.id)).toEqual({ truck: null, card: null });
  });

  test('taking a truck off Equipment keeps the file, on no truck', async () => {
    const [gone] = await db('equipment').insert({ name: 'Insurance test van 3', category: 'vehicle' }).returning('id');
    const card = await file({ equipment_id: gone.id });
    await db('equipment').where({ id: gone.id }).del();
    expect((await db('company_documents').where({ id: card.id }).first()).equipment_id).toBeNull();
  });
});
