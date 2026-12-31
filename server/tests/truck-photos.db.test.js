// The truck photos on real Postgres: one full set per Save, due twice a month, and the last set beside the new one.
// Only the picture store is a stand-in.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(async () => {}), deletePhoto: jest.fn(async () => {}), getViewUrl: jest.fn(async (key) => `https://signed/${key}`) }));

(SKIP ? describe.skip : describe)('truck photos (real PG)', () => {
  const db = require('../models/db');
  const PhotoService = require('../services/photos');
  const { saveTruckPhotos, truckPhotosDue, lastTruckPhotos } = require('../services/truck-photos');
  const SLOTS = ['front', 'rear', 'driver_side', 'passenger_side', 'cab', 'cargo', 'chemical_box'];
  const picture = () => ({ originalname: 'a.jpg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]) });
  const files = (slots = SLOTS) => new Map(slots.map((slot) => [slot, [picture()]]));
  let tech;
  let truck;

  beforeAll(async () => {
    [tech] = await db('technicians').insert({ name: 'Truck Photos Test' }).returning('*');
    [truck] = await db('equipment').insert({ name: 'Truck photos test van', category: 'vehicle', status: 'active', assigned_to: tech.id }).returning('*');
  });
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => db('truck_photo_sets').where({ vehicle_id: truck.id }).del());
  afterAll(async () => {
    await db('equipment').where({ id: truck.id }).del();
    await db('technicians').where({ id: tech.id }).del();
    await db.destroy();
  });

  const save = (more) => saveTruckPhotos({ technicianId: tech.id, vehicleId: truck.id, clientKey: 'page-key-0001', files: files(), ...more });
  const rows = () => db('truck_photo_sets').where({ vehicle_id: truck.id });

  test('a Save sent twice is one set, also when both arrive together', async () => {
    const [first, second] = await Promise.all([save(), save()]);
    expect(second.id).toBe(first.id);
    expect((await save()).id).toBe(first.id);
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(Object.keys(row.photos).sort()).toEqual([...SLOTS].sort());
    // Every picture stored for a copy that was not kept is taken back out.
    expect(PhotoService.putPhotoBuffer.mock.calls.length - PhotoService.deletePhoto.mock.calls.length).toBe(7);
  });

  test('refuses a set that is not one of each, a truck that changed, and a login without a truck, saving nothing', async () => {
    await expect(save({ files: files(SLOTS.slice(1)) })).rejects.toMatchObject({ code: 'invalid_results' });
    await expect(save({ files: files([...SLOTS.slice(1), 'roof']) })).rejects.toMatchObject({ code: 'invalid_results' });
    await expect(save({ vehicleId: tech.id })).rejects.toMatchObject({ code: 'kit_changed' });
    await expect(save({ technicianId: truck.id })).rejects.toMatchObject({ code: 'no_truck' });
    expect(await rows()).toEqual([]);
    expect(PhotoService.putPhotoBuffer).not.toHaveBeenCalled();
  });

  test('a truck handed over while the pictures upload saves nothing and keeps no pictures', async () => {
    PhotoService.putPhotoBuffer.mockImplementationOnce(() => db('equipment').where({ id: truck.id }).update({ assigned_to: null }));
    await expect(save()).rejects.toMatchObject({ code: 'no_truck' });
    await db('equipment').where({ id: truck.id }).update({ assigned_to: tech.id });
    expect(await rows()).toEqual([]);
    expect(PhotoService.deletePhoto).toHaveBeenCalledTimes(7);
  });

  test('is due from the 1st and from the 16th, Eastern time', async () => {
    const due = (now) => truckPhotosDue(truck.id, { now: new Date(now) });
    expect(await due('2027-01-02T15:00:00Z')).toBe(true);
    await save();
    await rows().update({ taken_at: '2027-01-02T15:00:00Z' });
    expect(await due('2027-01-16T04:30:00Z')).toBe(false); // 11:30 PM on the 15th
    expect(await due('2027-01-16T05:30:00Z')).toBe(true);
    expect(await due('2027-02-03T15:00:00Z')).toBe(true);
  });

  test('the office gets the newest two sets, newest first, without a picture that cannot be opened', async () => {
    for (const day of ['01', '02', '03']) {
      const { id } = await save({ clientKey: `page-key-00${day}` });
      await db('truck_photo_sets').where({ id }).update({ taken_at: `2027-01-${day}T15:00:00Z` });
    }
    PhotoService.getViewUrl.mockRejectedValueOnce(new Error('no link'));
    const sets = await lastTruckPhotos(truck.id);
    expect(sets.map((set) => set.takenAt.toISOString().slice(0, 10))).toEqual(['2027-01-03', '2027-01-02']);
    expect(sets.map((set) => Object.keys(set.photos).length).sort()).toEqual([6, 7]);
    expect(sets[1].photos.cab).toMatch(/^https:\/\/signed\//);
  });
});
