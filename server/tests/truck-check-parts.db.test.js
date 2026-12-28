// The truck check on real Postgres: migration 20261228020000's columns, the truck's own problem and its picture, one bell that
// closes with the last problem. Only the notification itself and the picture store are stand-ins.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(async () => {}), deletePhoto: jest.fn(async () => {}), getViewUrl: jest.fn(async (key) => `https://signed/${key}`) }));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({})) }));
jest.mock('../services/admin-alert-episodes', () => ({ ...jest.requireActual('../services/admin-alert-episodes'), closeAdminAlertKeys: jest.fn(async () => 1) }));

(SKIP ? describe.skip : describe)('truck check with the truck itself (real PG)', () => {
  const db = require('../models/db');
  const truckKit = require('../services/truck-kit');
  const { photoLinks } = require('../services/truck-check-extras');
  const { raiseAdminAlert } = require('../services/admin-alert-compose');
  const { closeAdminAlertKeys } = require('../services/admin-alert-episodes');
  const parts = (lights) => ['tires', 'lights', 'leaks', 'warning_lights'].map((part) => ({ part, state: part === 'lights' ? lights : 'ok', note: 'Left brake light out' }));
  let tech;
  let truck;
  let tool;

  beforeAll(async () => {
    [tech] = await db('technicians').insert({ name: 'Truck Parts Test' }).returning('*');
    [truck] = await db('equipment').insert({ name: 'Truck parts test van', category: 'vehicle', status: 'active', assigned_to: tech.id }).returning('*');
    [tool] = await db('equipment').insert({ name: 'Truck parts test meter', category: 'tool', status: 'active', assigned_vehicle_id: truck.id }).returning('*');
  });
  afterAll(async () => {
    await db('equipment').whereIn('id', [tool.id, truck.id]).del();
    await db('technicians').where({ id: tech.id }).del();
    await db.destroy();
  });

  const check = (lights, more) => truckKit.recordTruckCheck({ technicianId: tech.id, results: [{ equipmentId: tool.id, state: 'present' }], truck: parts(lights), ...more });
  const alerts = () => db('maintenance_alerts').where({ equipment_id: truck.id }).select('alert_type', 'status', 'photos');

  test('a problem is saved with its picture and rings; fixing it closes the bell', async () => {
    const photo = { originalname: 'light.jpg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]) };
    await check('problem', { photos: new Map([['lights', [photo]]]) });
    const [alert] = await alerts();
    expect(alert).toMatchObject({ alert_type: 'truck_lights', status: 'new', photos: [{ mimeType: 'image/jpeg' }] });
    expect(await photoLinks(alert.photos)).toEqual([{ url: `https://signed/${alert.photos[0].key}` }]);
    const row = await db('equipment_checks').where({ vehicle_id: truck.id }).first('truck_results');
    expect(row.truck_results.find((part) => part.part === 'lights')).toMatchObject({ state: 'problem', note: 'Left brake light out' });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect((await truckKit.truckKitStatus(tech.id)).truckParts.filter((part) => part.open_issue).map((part) => part.part)).toEqual(['lights']);

    await check('ok');
    expect(await alerts()).toEqual([expect.objectContaining({ status: 'resolved' })]);
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);
  });
});
