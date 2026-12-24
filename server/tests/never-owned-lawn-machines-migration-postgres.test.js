// The Classen and the EcoLawn leave the Equipment list and the tax register, on real PostgreSQL, inside a transaction that rolls back.
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
const migration = require('../models/migrations/20261224191000_never_owned_lawn_machines');

postgres('never owned lawn machines', () => {
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('equipment').whereIn('name', ['Classen TR-20H Dethatcher', 'EcoLawn 250 TopDresser/Spreader']).del();
    await trx('equipment_register').whereIn('name', ['Classen TR-20H Dethatcher', 'EcoLawn ECO 250S Topdresser']).del();
  });
  afterEach(() => trx.rollback());
  afterAll(() => db.destroy());

  const add = async (table, row) => (await trx(table).insert(row).returning('*'))[0];
  const get = ({ id }, table = 'equipment') => trx(table).where({ id }).first();
  const auditCount = async ({ id }) => Number((await trx('audit_log').where({ resource_id: String(id) }).count('* as n').first()).n);

  test('retires the machines, stops their reminders and alerts, and leaves other items alone', async () => {
    const classen = await add('equipment', { name: 'Classen TR-20H Dethatcher', category: 'dethatcher', status: 'active' });
    const pending = await add('equipment', { name: 'EcoLawn 250 TopDresser/Spreader', category: 'spreader', status: 'pending' });
    const other = await add('equipment', { name: 'Synthetic dethatcher', category: 'dethatcher', status: 'active' });
    const reminder = await add('maintenance_schedules', { equipment_id: classen.id, task_name: 'Oil', is_active: true });
    const alert = await add('maintenance_alerts', { equipment_id: classen.id, alert_type: 'maintenance_due', severity: 'high', title: 'Oil due', status: 'new' });

    await migration.up(trx);
    await migration.up(trx);

    expect((await get(classen)).status).toBe('retired');
    expect((await get(pending)).status).toBe('retired');
    expect((await get(other)).status).toBe('active');
    expect((await get(reminder, 'maintenance_schedules')).is_active).toBe(false);
    expect((await get(alert, 'maintenance_alerts')).status).toBe('resolved');
    expect(await auditCount(classen)).toBe(1);
  });

  test('a machine with an open truck check alert waits for its outcome', async () => {
    const classen = await add('equipment', { name: 'Classen TR-20H Dethatcher', category: 'dethatcher', status: 'active' });
    await add('maintenance_alerts', { equipment_id: classen.id, alert_type: 'tool_missing', severity: 'high', title: 'Missing', status: 'new' });
    await migration.up(trx);
    expect((await get(classen)).status).toBe('active');
  });

  test('the tax register stops counting them, without a disposal; a disposed row is kept as it is', async () => {
    const base = { asset_category: 'equipment', purchase_date: '2025-01-01', purchase_cost: 2800, section_179_elected: true, section_179_amount: 2800 };
    const live = await add('equipment_register', { ...base, name: 'Classen TR-20H Dethatcher' });
    const sold = await add('equipment_register', { ...base, name: 'EcoLawn ECO 250S Topdresser', disposed: true, disposal_date: '2026-02-01' });
    await migration.up(trx);
    expect(await get(live, 'equipment_register')).toMatchObject({ active: false, disposed: false, disposal_date: null, section_179_amount: '2800.00' });
    expect((await get(sold, 'equipment_register')).active).toBe(true);
    expect(await auditCount(live)).toBe(1);
  });
});
