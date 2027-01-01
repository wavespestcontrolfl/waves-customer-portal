/**
 * services/truck-kit.js — the truck check: a technician's
 * truck is the vehicle row assigned to them, its kit is the rows on that
 * truck, a check writes one equipment_checks row, missing or damaged items
 * open tool alerts (deduped on the open one), present items close their own,
 * and one office bell per truck rings and clears itself.
 *
 * db is a small in-memory fake over four tables covering exactly the query
 * shapes the service issues. reportEquipmentIssue, raiseAdminAlert and the
 * alert-episode close are mocked; the captured bell spec is run through the
 * REAL composeAdminAlert so the copy rules (docs/admin-notifications.md)
 * are proven, not assumed. No Postgres.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ gateEnvValue: jest.fn(() => false), isEnabled: jest.fn(() => false) }));
jest.mock('../models/db', () => {
  const state = { equipment: [], maintenance_alerts: [], equipment_checks: [], technicians: [], equipment_checklists: [], scheduled_services: [], scheduled_service_addons: [] };
  const norm = (col) => String(col).split('.').pop();
  const chain = (name) => {
    const table = String(name).split(' as ')[0];
    const c = { table, preds: [], order: [], patch: null, inserted: null, joins: [] };
    const add = (fn) => { c.preds.push(fn); return c; };
    c.where = (...args) => {
      if (args.length === 1 && typeof args[0] === 'object') return add((r) => Object.entries(args[0]).every(([k, v]) => r[norm(k)] === v));
      if (args.length === 2) return add((r) => r[norm(args[0])] === args[1]);
      throw new Error(`fake db: unsupported where ${JSON.stringify(args)}`);
    };
    c.whereIn = (col, vals) => add((r) => vals.includes(r[norm(col)]));
    c.whereNotIn = (col, vals) => add((r) => !vals.includes(r[norm(col)]));
    c.whereNull = (col) => add((r) => r[norm(col)] == null);
    c.whereNotNull = (col) => add((r) => r[norm(col)] != null);
    c.whereNot = (col, val) => add((r) => r[norm(col)] !== val);
    c.distinct = (...cols) => { c.cols = cols; c.distinctOn = cols; return c; };
    c.limit = (n) => { c.lim = n; return c; };
    c.leftJoin = (...args) => { c.joins.push(args); return c; };
    c.join = (...args) => { c.joins.push(args); return c; };
    c.orderBy = (...args) => {
      if (Array.isArray(args[0])) c.order = args[0].map((o) => ({ col: norm(o.column), dir: o.order || 'asc' }));
      else c.order = [{ col: norm(args[0]), dir: args[1] || 'asc' }];
      return c;
    };
    // Column projection like knex: 'c.id', 't.name as technician_name'.
    const project = (row, cols) => {
      if (!cols.length) return row;
      const out = {};
      for (const col of cols) {
        const [source, alias] = String(col).split(' as ');
        // A joined alias (t.name as technician_name) was already resolved by the join emulation.
        out[alias || norm(source)] = alias && row[alias] !== undefined ? row[alias] : row[norm(source)];
      }
      return out;
    };
    c.select = (...cols) => { c.cols = cols; return c; };
    c.insert = (row) => { c.inserted = row; return c; };
    c.update = (patch) => { c.patch = patch; return c; };
    const rows = () => {
      let list = state[table] || [];
      if (table === 'maintenance_alerts' && c.joins.length) {
        list = list.map((a) => ({ ...a, assigned_vehicle_id: (state.equipment.find((e) => e.id === a.equipment_id) || {}).assigned_vehicle_id }));
      }
      if ((table === 'scheduled_services' || table === 'scheduled_service_addons') && c.joins.length) {
        list = list.map((v) => { const svc = (state.services || []).find((s) => s.id === v.service_id) || {}; return { ...v, live_service_key: svc.service_key || null, live_category: svc.category || null }; });
      }
      if (table === 'equipment_checks' && c.joins.length) {
        list = list.map((k) => ({ ...k, technician_name: (state.technicians.find((t) => t.id === k.technician_id) || {}).name || null }));
      }
      list = list.filter((r) => c.preds.every((p) => p(r)));
      for (const { col, dir } of [...c.order].reverse()) {
        list = [...list].sort((a, b) => {
          const x = a[col] instanceof Date ? a[col].getTime() : a[col];
          const y = b[col] instanceof Date ? b[col].getTime() : b[col];
          const cmp = x < y ? -1 : x > y ? 1 : 0;
          return dir === 'desc' ? -cmp : cmp;
        });
      }
      return c.lim ? list.slice(0, c.lim) : list;
    };
    c.first = async (...cols) => { const row = rows()[0]; return row ? project(row, cols) : null; };
    c.returning = async () => {
      const row = { id: `${table}-${state[table].length + 1}`, ...c.inserted };
      state[table].push(row);
      return [row];
    };
    c.then = (resolve, reject) => {
      let out;
      if (c.patch) {
        out = 0;
        for (const r of state[table]) if (c.preds.every((p) => p(r))) { Object.assign(r, c.patch); out += 1; }
      } else {
        out = rows().map((r) => project(r, c.cols || []));
        if (c.distinctOn) out = out.filter((r, i, all) => all.findIndex((x) => JSON.stringify(x) === JSON.stringify(r)) === i);
      }
      return Promise.resolve(out).then(resolve, reject);
    };
    return c;
  };
  const db = (name) => chain(name);
  db.__state = state;
  db.raw = jest.fn(async () => ({ rows: [] }));
  // A transaction over the in-memory tables: the callback runs on the same
  // handle, and a throw restores every table (so a test can prove rollback).
  db.transaction = jest.fn(async (fn) => {
    const snapshot = JSON.parse(JSON.stringify(state));
    try {
      return await fn(db);
    } catch (err) {
      for (const key of Object.keys(state)) state[key] = snapshot[key];
      throw err;
    }
  });
  return db;
});
jest.mock('../services/equipment-maintenance', () => ({
  reportEquipmentIssue: jest.fn(async (args) => {
    const db = require('../models/db');
    const row = {
      id: `alert-${db.__state.maintenance_alerts.length + 1}`, equipment_id: args.equipmentId, alert_type: args.alertType,
      severity: args.severity, title: args.title, description: args.description, status: 'new', created_at: new Date(),
    };
    db.__state.maintenance_alerts.push(row);
    return row;
  }),
}));
jest.mock('../services/admin-alert-compose', () => {
  const real = jest.requireActual('../services/admin-alert-compose');
  return { ...real, raiseAdminAlert: jest.fn(async () => ({ id: 'bell-1' })) };
});
jest.mock('../services/admin-alert-episodes', () => ({ closeAdminAlertKeys: jest.fn(async () => 1) }));

jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(async () => {}), deletePhoto: jest.fn(async () => {}), getViewUrl: jest.fn(async (key) => `https://signed/${key}`) }));

const db = require('../models/db');
const PhotoService = require('../services/photos');
const { reportEquipmentIssue } = require('../services/equipment-maintenance');
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
const { closeAdminAlertKeys } = require('../services/admin-alert-episodes');
const truckKit = require('../services/truck-kit');

const TECH = '11111111-2222-4333-8444-555555555555';
const TRUCK = '22222222-2222-4333-8444-555555555555';
const METER = '33333333-2222-4333-8444-555555555555';
const SPRAYER = '44444444-2222-4333-8444-555555555555';
const RETIRED = '55555555-2222-4333-8444-555555555555';
const NOW = new Date('2026-10-23T12:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000);

function seed({ truckAssigned = true } = {}) {
  const s = db.__state;
  s.technicians = [{ id: TECH, name: 'Synthetic Tech' }];
  s.equipment = [
    { id: TRUCK, name: 'Ford Transit 250 AWD', asset_tag: 'VEH-001', category: 'vehicle', status: 'active', assigned_to: truckAssigned ? TECH : null },
    { id: METER, name: 'Moisture meter', asset_tag: 'T-002', category: 'tool', status: 'active', assigned_vehicle_id: TRUCK, condition_rating: 8 },
    { id: SPRAYER, name: 'B&G 1 gal. sprayer', asset_tag: 'T-001', category: 'sprayer', status: 'active', assigned_vehicle_id: TRUCK, condition_rating: 7 },
    { id: RETIRED, name: 'Old duster', category: 'tool', status: 'retired', assigned_vehicle_id: TRUCK },
  ];
  s.maintenance_alerts = [];
  s.equipment_checks = [];
  s.equipment_checklists = [];
  s.scheduled_services = [];
  s.scheduled_service_addons = [];
  s.services = [];
}

beforeEach(() => {
  jest.clearAllMocks();
  seed();
});

describe('truckKitStatus', () => {
  test('no truck assigned: nothing due, nothing listed', async () => {
    seed({ truckAssigned: false });
    expect(await truckKit.truckKitStatus(TECH, { now: NOW })).toEqual({ enabled: true, truck: null, truckParts: [], kit: [], lastCheck: null, due: false, intervalDays: 7, gaps: [] });
  });

  test('lists the live rows on the truck, never a retired one, and is due with no check on record', async () => {
    const status = await truckKit.truckKitStatus(TECH, { now: NOW });
    expect(status.truck).toEqual({ id: TRUCK, name: 'Ford Transit 250 AWD', asset_tag: 'VEH-001' });
    expect(status.kit.map((i) => i.name)).toEqual(['B&G 1 gal. sprayer', 'Moisture meter']);
    expect(status.kit.every((i) => i.open_issue === null)).toBe(true);
    expect(status.lastCheck).toBeNull();
    expect(status.due).toBe(true);
  });

  test('a check 3 days ago is not due, 8 days ago is, and an open tool alert rides along as open_issue', async () => {
    db.__state.equipment_checks.push({ id: 'k1', vehicle_id: TRUCK, technician_id: TECH, checked_at: daysAgo(3), item_count: 2, missing_count: 0, damaged_count: 0 });
    let status = await truckKit.truckKitStatus(TECH, { now: NOW });
    expect(status.due).toBe(false);
    expect(status.lastCheck).toEqual(expect.objectContaining({ id: 'k1', technician_name: 'Synthetic Tech' }));

    db.__state.equipment_checks = [{ id: 'k0', vehicle_id: TRUCK, technician_id: TECH, checked_at: daysAgo(8), item_count: 2, missing_count: 1, damaged_count: 0 }];
    db.__state.maintenance_alerts.push({ id: 'a1', equipment_id: METER, alert_type: 'tool_missing', status: 'new', created_at: daysAgo(8) });
    status = await truckKit.truckKitStatus(TECH, { now: NOW });
    expect(status.due).toBe(true);
    expect(status.kit.find((i) => i.id === METER).open_issue).toBe('missing');
  });

  test('an empty kit is never due', async () => {
    db.__state.equipment = db.__state.equipment.filter((e) => e.category === 'vehicle');
    const status = await truckKit.truckKitStatus(TECH, { now: NOW });
    expect(status.kit).toEqual([]);
    expect(status.due).toBe(false);
  });
});

describe('recordTruckCheck', () => {
  const results = (meter, sprayer, notes = {}) => [
    { equipmentId: METER, state: meter, note: notes.meter },
    { equipmentId: SPRAYER, state: sprayer, note: notes.sprayer },
  ];

  test('refuses a technician with no truck', async () => {
    seed({ truckAssigned: false });
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: [], now: NOW })).rejects.toMatchObject({ code: 'no_truck' });
  });

  test('two live trucks on one technician: the check and the status refuse, readiness shows a hold', async () => {
    db.__state.equipment.push({ id: '77777777-2222-4333-8444-555555555555', name: 'Second van', category: 'vehicle', status: 'active', assigned_to: TECH });
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: results('present', 'present'), now: NOW })).rejects.toMatchObject({ code: 'ambiguous_truck' });
    await expect(truckKit.truckKitStatus(TECH, { now: NOW })).rejects.toMatchObject({ code: 'ambiguous_truck' });
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'termite' })).toEqual({ kind: 'tools', status: 'hold', label: 'Two trucks assigned to the technician', tools: [] });
    expect(db.__state.equipment_checks).toHaveLength(0);
  });

  test('a retry with the same client key replays the saved check: one row, one bell', async () => {
    const first = await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), clientKey: 'page-key-0001', now: NOW });
    const again = await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), clientKey: 'page-key-0001', now: NOW });
    expect(again).toEqual({ check: first.check, replayed: true });
    expect(db.__state.equipment_checks).toHaveLength(1);
    expect(db.__state.equipment_checks[0].client_key).toBe('page-key-0001');
    // Each result line snapshots the key the item carried at the check.
    expect(JSON.parse(db.__state.equipment_checks[0].results).map((r) => r.kit_key)).toEqual([null, null]);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: results('present', 'present'), clientKey: 'bad key!' })).rejects.toMatchObject({ code: 'invalid_results' });
  });

  test('a truck handed to someone else while the check was open writes nothing', async () => {
    // The lock is where the office's handover lands: once taken, the truck is no longer this technician's.
    db.raw.mockImplementationOnce(async () => { db.__state.equipment.find((e) => e.id === TRUCK).assigned_to = 'someone-else'; return { rows: [] }; });
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: results('present', 'present'), now: NOW })).rejects.toMatchObject({ code: 'kit_changed' });
    expect(db.__state.equipment_checks).toHaveLength(0);
  });

  test('openToolAlertFor finds the open tool alert on one item only', async () => {
    db.__state.maintenance_alerts.push({ id: 'a1', equipment_id: METER, alert_type: 'tool_missing', status: 'resolved' }, { id: 'a2', equipment_id: METER, alert_type: 'maintenance_due', status: 'new' });
    expect(await truckKit.openToolAlertFor(METER)).toBeNull();
    db.__state.maintenance_alerts.push({ id: 'a3', equipment_id: METER, alert_type: 'tool_damaged', status: 'acknowledged' });
    expect(await truckKit.openToolAlertFor(METER)).toEqual({ id: 'a3' });
  });

  test('refuses bad results and a list that no longer matches the kit', async () => {
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: 'nope', now: NOW })).rejects.toMatchObject({ code: 'invalid_results' });
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: [{ equipmentId: METER, state: 'gone' }], now: NOW })).rejects.toMatchObject({ code: 'invalid_results' });
    const changed = truckKit.recordTruckCheck({ technicianId: TECH, results: [{ equipmentId: METER, state: 'present' }], now: NOW });
    await expect(changed).rejects.toMatchObject({ code: 'kit_changed', kit: expect.arrayContaining([expect.objectContaining({ id: SPRAYER })]) });
    expect(db.__state.equipment_checks).toHaveLength(0);
  });

  test('a clean check writes one row, opens no alert and closes the truck bell', async () => {
    const out = await truckKit.recordTruckCheck({ technicianId: TECH, results: results('present', 'present'), now: NOW });
    expect(out.check).toEqual(expect.objectContaining({ item_count: 2, missing_count: 0, damaged_count: 0 }));
    const [row] = db.__state.equipment_checks;
    expect(row).toEqual(expect.objectContaining({ vehicle_id: TRUCK, technician_id: TECH, checked_at: NOW, item_count: 2 }));
    // jsonb takes a string, never a JS array (waves-db 5d).
    expect(typeof row.results).toBe('string');
    expect(JSON.parse(row.results)).toEqual([
      { equipment_id: SPRAYER, state: 'present', note: '', kit_key: null },
      { equipment_id: METER, state: 'present', note: '', kit_key: null },
    ]);
    expect(reportEquipmentIssue).not.toHaveBeenCalled();
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(expect.anything(), [`truck-kit:${TRUCK}`], 'tool_alerts_resolved', expect.objectContaining({ now: NOW }));
    // One transaction per check, serialized per truck.
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', [`truck-kit:${TRUCK}`]);
  });

  test('the check row, its alerts and the bell commit together: a failed bell leaves no check behind', async () => {
    raiseAdminAlert.mockRejectedValueOnce(new Error('notifications down'));
    await expect(truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), now: NOW })).rejects.toThrow('notifications down');
    expect(db.__state.equipment_checks).toHaveLength(0);
    expect(db.__state.maintenance_alerts).toHaveLength(0);
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).due).toBe(true);
  });

  test('missing and damaged items open one alert each and ring one bell whose copy passes the rule', async () => {
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'damaged', { sprayer: 'Pump leaks' }), now: NOW });
    expect(reportEquipmentIssue).toHaveBeenCalledTimes(2);
    expect(reportEquipmentIssue).toHaveBeenCalledWith(expect.objectContaining({
      equipmentId: METER, technicianId: TECH, alertType: 'tool_missing', severity: 'high', adjustCondition: false,
      title: 'Missing: Moisture meter T-002 (truck check by Synthetic Tech)',
    }));
    expect(reportEquipmentIssue).toHaveBeenCalledWith(expect.objectContaining({
      equipmentId: SPRAYER, alertType: 'tool_damaged', adjustCondition: true, description: expect.stringContaining('Pump leaks'),
    }));
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(category).toBe('truck_kit');
    // The real composer throws on any copy-rule break (NODE_ENV=test).
    const composed = composeAdminAlert(spec);
    expect(composed.headline).toBe('Inventory — find or replace 2 tools on VEH-001');
    expect(composed.why).toBe('Synthetic found missing Moisture meter and damaged B&G 1 gal sprayer on the truck check');
    expect(composed.metadata).toEqual(expect.objectContaining({ subject: { type: 'equipment', id: TRUCK }, doneWhen: 'tool_alerts_resolved', who: 'person' }));
    // bellDefault, not bell: the owner can silence the truck_kit category in Settings.
    expect(opts).toEqual(expect.objectContaining({ dedupeKey: `truck-kit:${TRUCK}`, dedupeOpenOnly: true, refreshOnDedupe: true, bellDefault: true, trx: expect.anything(), dedupeVersion: expect.stringMatching(/^check:/) }));
    expect(opts.bell).toBeUndefined();
    expect(require('../services/notification-bell-policy').OVERRIDABLE_CATEGORIES).toContain('truck_kit');
    expect(reportEquipmentIssue.mock.calls.every(([args]) => args.conn)).toBe(true);
    // Names and tags only: the technician's note never rides in the bell detail.
    expect(opts.detail).toBe('Missing: Moisture meter (T-002)\nDamaged: B&G 1 gal. sprayer (T-001)');
    expect(opts.detail).not.toContain('Pump leaks');
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('the same item still missing refreshes its open alert instead of doubling it; marking it present closes it', async () => {
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), now: daysAgo(7) });
    expect(db.__state.maintenance_alerts).toHaveLength(1);
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present', { meter: 'Still gone' }), now: NOW });
    expect(reportEquipmentIssue).toHaveBeenCalledTimes(1);
    expect(db.__state.maintenance_alerts).toHaveLength(1);
    expect(db.__state.maintenance_alerts[0]).toEqual(expect.objectContaining({ status: 'new', description: expect.stringContaining('Still gone'), updated_at: NOW }));
    expect(raiseAdminAlert).toHaveBeenCalledTimes(2);
    // A repeat with no note keeps the earlier description (where it was last seen).
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), now: NOW });
    expect(db.__state.maintenance_alerts).toHaveLength(1);
    expect(db.__state.maintenance_alerts[0].description).toContain('Still gone');

    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('present', 'present'), now: NOW });
    expect(db.__state.maintenance_alerts[0]).toEqual(expect.objectContaining({ status: 'resolved', resolved_at: NOW, resolved_by: 'truck check by Synthetic Tech' }));
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);
  });

  test('a tool that was missing and is now damaged keeps one open alert', async () => {
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('missing', 'present'), now: daysAgo(7) });
    await truckKit.recordTruckCheck({ technicianId: TECH, results: results('damaged', 'present'), now: NOW });
    const open = db.__state.maintenance_alerts.filter((a) => a.status === 'new');
    expect(open).toHaveLength(1);
    expect(open[0]).toEqual(expect.objectContaining({ equipment_id: METER, alert_type: 'tool_damaged' }));
    expect(db.__state.maintenance_alerts.find((a) => a.alert_type === 'tool_missing')).toEqual(expect.objectContaining({ status: 'resolved', resolved_by: 'truck check by Synthetic Tech: now damaged' }));
  });

  test('a very long truck name still fits the headline', () => {
    const spec = truckKit.bellSpec({
      truck: { id: TRUCK, name: 'A truck with an unreasonably long display name for the fleet list', asset_tag: null },
      technician: { name: 'Synthetic Tech' }, missing: [{ name: 'Flashlight' }], damaged: [],
    });
    expect(composeAdminAlert(spec).headline.length).toBeLessThanOrEqual(60);
  });
});

describe('the truck itself on the check', () => {
  const tools = [{ equipmentId: METER, state: 'present' }, { equipmentId: SPRAYER, state: 'present' }];
  const parts = (problems = {}) => ['tires', 'lights', 'leaks', 'warning_lights'].map((part) => (part in problems ? { part, state: 'problem', note: problems[part] } : { part, state: 'ok' }));
  const check = (truck, more = {}) => truckKit.recordTruckCheck({ technicianId: TECH, results: tools, truck, now: NOW, ...more });
  const jpg = (name) => ({ originalname: name, buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]) });
  const openTypes = () => db.__state.maintenance_alerts.filter((a) => a.status === 'new').map((a) => a.alert_type);

  test('a problem opens an alert on the truck, keeps its note and pictures there, and rings the office without the note', async () => {
    await check(parts({ lights: 'Left brake light out' }), { photos: new Map([['lights', [jpg('light.jpg')]]]) });
    const [alert] = db.__state.maintenance_alerts;
    expect(alert).toEqual(expect.objectContaining({ equipment_id: TRUCK, alert_type: 'truck_lights', title: 'Problem: Lights VEH-001 (truck check by Synthetic Tech)', description: expect.stringContaining('Left brake light out') }));
    expect(JSON.parse(alert.photos)).toEqual([{ key: expect.stringContaining(TECH), mimeType: 'image/jpeg' }]);
    expect(JSON.parse(db.__state.equipment_checks[0].truck_results).map((r) => [r.part, r.state])).toEqual([['tires', 'ok'], ['lights', 'problem'], ['leaks', 'ok'], ['warning_lights', 'ok']]);
    const [, spec, opts] = raiseAdminAlert.mock.calls[0];
    const composed = composeAdminAlert(spec);
    expect(composed.headline).toBe('Inventory — check the lights on VEH-001');
    expect(composed.why).toBe('Synthetic found a problem with the lights on the truck check');
    expect(opts.detail).toBe('Problem: Lights (VEH-001)');
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).truckParts.filter((p) => p.open_issue).map((p) => p.part)).toEqual(['lights']);
  });

  test('a truck without a tag is named by its name', async () => {
    db.__state.equipment.find((row) => row.id === TRUCK).asset_tag = null;
    await check(parts({ lights: '' }));
    expect(db.__state.maintenance_alerts[0].title).toBe('Problem: Lights Ford Transit 250 AWD (truck check by Synthetic Tech)');
  });

  test('refuses answers given for another truck, and closes nothing on this one', async () => {
    await check(parts({ lights: '' }), { vehicleId: TRUCK });
    await expect(check(parts(), { vehicleId: METER })).rejects.toMatchObject({ code: 'kit_changed' });
    expect(openTypes()).toEqual(['truck_lights']);
    expect(db.__state.equipment_checks).toHaveLength(1);
  });

  test('truck and tool problems ring one bell whose copy passes the rule', async () => {
    await check(parts({ tires: '', warning_lights: '' }), { results: [{ equipmentId: METER, state: 'missing' }, tools[1]] });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(composeAdminAlert(raiseAdminAlert.mock.calls[0][1]).headline).toBe('Inventory — 3 problems to fix on VEH-001');
  });

  test('an open truck problem holds the bell until a check says OK; a check without the truck leaves it open', async () => {
    await check(parts({ leaks: 'Oil under the engine' }));
    await check(undefined);
    expect(openTypes()).toEqual(['truck_leaks']);
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();
    await check(parts());
    expect(openTypes()).toEqual([]);
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);
  });

  test('refuses a truck answer that is not every part, before any picture goes up', async () => {
    const photos = new Map([['lights', [jpg('light.jpg')]]]);
    for (const truck of [[], parts().slice(1), [...parts().slice(1), { part: 'tires', state: 'flat' }], 'ok']) {
      await expect(check(truck, { photos })).rejects.toMatchObject({ code: 'invalid_results' });
    }
    expect(PhotoService.putPhotoBuffer).not.toHaveBeenCalled();
    expect(db.__state.equipment_checks).toHaveLength(0);
  });

  test('pictures of a refused or repeated check are taken back out; a repeat report without any keeps the first ones', async () => {
    const photos = new Map([['lights', [jpg('light.jpg')]]]);
    await expect(check(parts({ lights: '' }), { results: [tools[0]], photos })).rejects.toMatchObject({ code: 'kit_changed' });
    expect(PhotoService.deletePhoto).toHaveBeenCalledTimes(1);
    await check(parts({ lights: '' }), { photos, clientKey: 'page-key-0001' });
    await check(parts({ lights: '' }), { photos, clientKey: 'page-key-0001' });
    expect(PhotoService.deletePhoto).toHaveBeenCalledTimes(2);
    const kept = db.__state.maintenance_alerts[0].photos;
    await check(parts({ lights: 'Still out' }));
    expect(db.__state.maintenance_alerts).toHaveLength(1);
    expect(db.__state.maintenance_alerts[0].photos).toBe(kept);
  });
});

describe('closeTruckBellIfClear', () => {
  test('leaves the bell while a tool alert on the truck is open, closes it once none is', async () => {
    db.__state.maintenance_alerts.push({ id: 'a1', equipment_id: METER, alert_type: 'tool_missing', status: 'acknowledged' });
    expect(await truckKit.closeTruckBellIfClear(TRUCK, NOW)).toBe(false);
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();
    db.__state.maintenance_alerts[0].status = 'resolved';
    expect(await truckKit.closeTruckBellIfClear(TRUCK, NOW)).toBe(true);
    expect(closeAdminAlertKeys).toHaveBeenCalledTimes(1);
  });

  test('a maintenance alert that is not a tool alert never holds the bell', async () => {
    db.__state.maintenance_alerts.push({ id: 'a1', equipment_id: METER, alert_type: 'maintenance_due', status: 'new' });
    expect(await truckKit.closeTruckBellIfClear(TRUCK, NOW)).toBe(true);
  });
});

test('checkDue: never checked, or 7 or more days ago', () => {
  expect(truckKit.checkDue(null, NOW)).toBe(true);
  expect(truckKit.checkDue(daysAgo(6.9), NOW)).toBe(false);
  expect(truckKit.checkDue(daysAgo(7), NOW)).toBe(true);
  expect(truckKit.checkDue('not a date', NOW)).toBe(true);
});

// PR 2: the job-type gap check. Keys on checklist items name required tools;
// a truck with keyed rows that lacks one is a gap, for the readiness strip and
// the technician's Today page.
describe('tool gaps by kit key', () => {
  const CHECKLIST = (line, items) => ({ id: `c-${line}`, service_line: line, checklist_items: JSON.stringify([{ category: 'Inspection', items }]) });
  const seedKeys = () => {
    db.__state.equipment_checklists = [
      CHECKLIST('termite', [
        { item: 'Moisture meter', required: true, kit_key: 'moisture_meter' },
        { item: 'Foam drill kit', required: false, kit_key: 'foam_drill_kit' },
        { item: 'Product label available', required: true },
      ]),
      CHECKLIST('pest', [{ item: 'B&G 1 gal sprayer (interior)', required: true, kit_key: 'bg_sprayer' }, { item: 'Flashlight', required: true, kit_key: 'flashlight' }]),
    ];
    db.__state.scheduled_services = [];
  };
  beforeEach(seedKeys);

  test('a combined job reads every line its name mentions, once each', () => {
    expect(truckKit.serviceLinesFor('Quarterly Pest + Termite Bait Station')).toEqual(['pest', 'termite']);
    expect(truckKit.serviceLinesFor('Pest & Rodent Control')).toEqual(['pest', 'rodent']);
    expect(truckKit.serviceLinesFor('Termite Inspection')).toEqual(['termite']);
    // A single-service name with another line's word in it stays one line; only composite syntax adds companions.
    expect(truckKit.serviceLinesFor('Lawn Pest Treatment')).toEqual(['lawn']);
    expect(truckKit.serviceLinesFor('Rodent Pest Control', { serviceKey: 'rodent_general_one_time' })).toEqual(['rodent']);
    expect(truckKit.serviceLinesFor('Lawn and Pest Program')).toEqual(['lawn', 'pest']);
    expect(truckKit.serviceLinesFor('')).toEqual([]);
  });

  test('a consultation needs no treatment tools; a diagnostic inspection still does', () => {
    expect(truckKit.serviceLinesFor('Waves Assessment')).toEqual([]);
    expect(truckKit.serviceLinesFor('Property Review', { serviceKey: 'waves_assessment' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Lawn Consultation')).toEqual([]);
    expect(truckKit.serviceLinesFor('New Customer Property Inspection', { serviceKey: 'new_customer_inspection' })).toEqual([]);
    expect(truckKit.serviceLinesFor('New Customer Property Inspection')).toEqual([]);
    expect(truckKit.serviceLinesFor('Pest Inspection Service', { serviceKey: 'pest_inspection' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Pest Inspection Service')).toEqual([]);
    // The misting design visit is a consultation by the shared predicate; a misting service still needs the sprayer.
    expect(truckKit.serviceLinesFor('Mosquito Misting System', { serviceKey: 'mosquito_misting_system' })).toEqual([]);
    // A keyless misting phase row is "not yet built" by the shared override: no program, no tools.
    expect(truckKit.serviceLinesFor('Mosquito Misting System Refill')).toEqual([]);
    // Registry lanes with no field tools: billing riders, the appointment placeholder, trunk injection.
    expect(truckKit.serviceLinesFor('Termite Bond (1-Year Term)', { serviceKey: 'termite_bond_1yr' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Termite Warranty Renewal', { serviceKey: 'termite_renewal' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Waves Pest Control Appointment', { serviceKey: 'general_appointment' })).toEqual([]);
    // The WaveGuard onboarding visit shares that lane but treats: it keeps its tools.
    expect(truckKit.serviceLinesFor('WaveGuard Initial Setup', { serviceKey: 'waveguard_initial_setup', serviceCategory: 'pest_control' })).toEqual(['pest']);
    // Trapping work (wildlife, rodent trapping) uses traps, not the keyed kit.
    expect(truckKit.serviceLinesFor('Wildlife Trapping', { serviceKey: 'wildlife_trapping', serviceCategory: 'specialty' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Rodent Trapping', { serviceKey: 'rodent_trapping' })).toEqual([]);
    // Bed bug work has no keyed kit represented: no hold.
    expect(truckKit.serviceLinesFor('Bed Bug Treatment', { serviceKey: 'bed_bug_treatment' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Palm Injection Service', { serviceKey: 'palm_injection' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Semiannual Palm Injection Service')).toEqual([]);
    // An unknown legacy key is NOT a lane: it still reads by name.
    expect(truckKit.serviceLinesFor('Quarterly Pest Control', { serviceKey: 'some_old_key' })).toEqual(['pest']);
    // Catalog category "inspection" is NOT an exemption: the WDO letter needs the meter and probe.
    expect(truckKit.serviceLinesFor('WDO Inspection (Termite Letter)', { serviceKey: 'wdo_inspection' })).toEqual(['termite']);
    expect(truckKit.serviceLinesFor('Lawn Health Inspection', { serviceKey: 'lawn_inspection' })).toEqual(['lawn']);
    // The lawn_inspection row was renamed "Lawn Assessment": the key wins over the consultation-looking name.
    expect(truckKit.serviceLinesFor('Lawn Assessment', { serviceKey: 'lawn_inspection' })).toEqual(['lawn']);
    // By name alone it is still the diagnostic (the production row is named that way), not a consultation.
    expect(truckKit.serviceLinesFor('Lawn Assessment')).toEqual(['lawn']);
    // ...and as a diagnostic it needs the instruments, never the spreader.
    expect(truckKit.requirementsFor('Lawn Assessment', { serviceKey: 'lawn_inspection' }).restrict).toEqual({ lawn: new Set(['soil_probe', 'soil_thermometer']) });
  });

  test('a bait station or foam job promotes its optional kit to required', async () => {
    db.__state.equipment_checklists = [CHECKLIST('termite', [
      { item: 'Moisture meter', required: true, kit_key: 'moisture_meter' },
      { item: 'Bait station keys and replacement cartridges', required: false, kit_key: 'bait_station_key' },
      { item: 'Foam drill kit and patch materials', required: false, kit_key: 'foam_drill_kit' },
    ])];
    expect(truckKit.requirementsFor('Termite Bait Station System', { serviceKey: 'termite_bait' })).toEqual({ lines: ['termite'], promote: new Set(['bait_station_key']), restrict: { termite: null } });
    expect(truckKit.requirementsFor('Drill and Foam Treatment', { serviceKey: 'foam_drill' }).promote).toEqual(new Set(['foam_drill_kit']));
    expect(truckKit.requirementsFor('Termite Spot Treatment Service', { serviceKey: 'termite_spot_treatment' }).promote).toEqual(new Set(['foam_drill_kit']));
    expect(truckKit.requirementsFor('Termite Spot Treatment Service').promote).toEqual(new Set(['foam_drill_kit']));
    // The matcher's bait_monitoring list covers the station install and the cartridge replacement.
    expect(truckKit.requirementsFor('Termite Installation Setup', { serviceKey: 'termite_installation_setup' }).promote).toEqual(new Set(['bait_station_key']));
    expect(truckKit.requirementsFor('Cartridge Replacement', { serviceKey: 'termite_cartridge_replacement' }).promote).toEqual(new Set(['bait_station_key']));
    // A promotion stays on its line: a lawn insect spot add-on never asks for the foam kit.
    expect(truckKit.requirementsFor('Termite Bait Station System', { serviceKey: 'termite_bait', addons: [{ name: 'Lawn Insect Spot Treatment', serviceKey: 'area_addon_lawn_insect_spot', category: 'lawn_care' }] }).promote).toEqual(new Set(['bait_station_key']));
    expect(truckKit.requirementsFor('WDO Inspection (Termite Letter)', { serviceKey: 'wdo_inspection' }).promote).toEqual(new Set());
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'WDO Inspection (Termite Letter)' })).toBeNull();
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Termite Bait Station System', serviceKey: 'termite_bait' }))
      .toEqual(expect.objectContaining({ tools: ['bait_station_key'], label: 'Truck lacks Bait station keys and replacement cartridges' }));
    // A termite bait add-on on a pest visit promotes the same kit.
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Quarterly Pest Control', addons: [{ name: 'Termite Bait Station System', serviceKey: 'termite_bait' }] }))
      .toEqual(expect.objectContaining({ tools: expect.arrayContaining(['bait_station_key']) }));
  });

  test('a truck stays configured after its last keyed tool moves away: the latest check named a keyed row', async () => {
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    db.__state.equipment_checks = [{ id: 'k1', vehicle_id: TRUCK, technician_id: TECH, checked_at: daysAgo(1), results: JSON.stringify([{ equipment_id: METER, state: 'present', note: '', kit_key: 'moisture_meter' }, { equipment_id: SPRAYER, state: 'present', note: '', kit_key: null }]) }];
    db.__state.equipment.find((e) => e.id === METER).assigned_vehicle_id = null;
    expect(await truckKit.truckHasKeys(TRUCK)).toBe(true);
    // The snapshot, not the row: clearing the moved item's key later changes nothing.
    db.__state.equipment.find((e) => e.id === METER).kit_key = null;
    expect(await truckKit.truckHasKeys(TRUCK)).toBe(true);
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([{ kit_key: 'moisture_meter', label: 'Moisture meter' }]);
    // Emptying the truck (every live row moved off) clears the configured state.
    db.__state.equipment.find((e) => e.id === SPRAYER).assigned_vehicle_id = null;
    expect(await truckKit.truckHasKeys(TRUCK)).toBe(false);
    db.__state.equipment.find((e) => e.id === SPRAYER).assigned_vehicle_id = TRUCK;
    expect(await truckKit.truckHasKeys(TRUCK)).toBe(true);
    // A truck that never had a keyed row or a check stays unjudged.
    db.__state.equipment_checks = [];
    expect(await truckKit.truckHasKeys(TRUCK)).toBe(false);
  });

  test('a legacy visit with no snapshot reads its identity from the linked catalog row on Today', async () => {
    db.__state.equipment_checklists = [CHECKLIST('lawn', [{ item: 'Soil probe (thatch)', required: true, kit_key: 'soil_probe' }])];
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    db.__state.services = [{ id: 'svc-lawn-insp', service_key: 'lawn_inspection', category: 'inspection' }];
    const today = require('../utils/datetime-et').etDateString(NOW);
    db.__state.scheduled_services = [{ id: 'v1', technician_id: TECH, scheduled_date: today, status: 'confirmed', service_type: 'Lawn Assessment', service_id: 'svc-lawn-insp' }];
    // By name alone "Lawn Assessment" reads as a consultation; the live key says lawn_inspection.
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).gaps).toEqual([{ serviceId: 'v1', serviceType: 'Lawn Assessment', missing: ['Soil probe (thatch)'] }]);
    // The catalog's own fire ant service is the same spreader job, never the pest kit.
    expect(truckKit.requirementsFor('Fire Ant Treatment', { serviceKey: 'fire_ant', serviceCategory: 'pest_control' })).toEqual({ lines: ['lawn'], promote: new Set(), restrict: { lawn: new Set(['push_spreader']) } });
    // Flea work is the same yard gear; nest work and any other specialty row without a focused entry has no keyed kit.
    expect(truckKit.requirementsFor('Flea & Tick Treatment', { serviceKey: 'flea_tick', serviceCategory: 'specialty' }).restrict).toEqual({ lawn: new Set(['push_spreader']), tree_shrub: new Set(['backpack_sprayer']) });
    expect(truckKit.serviceLinesFor('Bee & Wasp Removal', { serviceKey: 'bee_wasp_removal', serviceCategory: 'specialty' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Mud Dauber Removal', { serviceKey: 'mud_dauber_removal' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Yellow Jacket Nest Removal')).toEqual([]);
    expect(truckKit.serviceLinesFor('Some Specialty Job', { serviceKey: 'specialty_misc', serviceCategory: 'specialty' })).toEqual([]);
    // Tick control is the yard gear: the spreader and the backpack, nothing interior.
    expect(truckKit.requirementsFor('Tick Control', { serviceKey: 'tick_control', serviceCategory: 'specialty' })).toEqual({ lines: ['lawn', 'tree_shrub'], promote: new Set(), restrict: { lawn: new Set(['push_spreader']), tree_shrub: new Set(['backpack_sprayer']) } });
    // The fire ant yard add-on is a spreader job, never the probe.
    expect(truckKit.requirementsFor('Fire Ant Yard Treatment', { serviceKey: 'area_addon_fire_ant_yard', serviceCategory: 'lawn_care' })).toEqual({ lines: ['lawn'], promote: new Set(), restrict: { lawn: new Set(['push_spreader']) } });
  });

  test('the optional soil tools are asked for on a lawn assessment, never on lawn care', async () => {
    db.__state.equipment_checklists = [CHECKLIST('lawn', [
      { item: 'Soil probe (thatch)', required: false, kit_key: 'soil_probe' }, { item: 'Soil thermometer', required: false, kit_key: 'soil_thermometer' }])];
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Lawn Care Service' })).toBeNull();
    expect((await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Lawn Assessment', serviceKey: 'lawn_inspection' })).tools).toEqual(['soil_probe', 'soil_thermometer']);
  });

  test('mechanical lawn work and the web sweep need no treatment tools', () => {
    expect(truckKit.serviceLinesFor('Lawn Dethatching Service')).toEqual([]);
    expect(truckKit.serviceLinesFor('Core Aeration', { serviceKey: 'lawn_aeration' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Lawn Plugging Service', { serviceKey: 'plugging' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Top Dressing', { serviceKey: 'top_dressing' })).toEqual([]);
    expect(truckKit.serviceLinesFor('Quarterly Pest Control', { addons: [{ name: 'Web Sweep', serviceKey: 'area_addon_web_sweep' }] })).toEqual(['pest']);
    // The web sweep is a focused pest job: the cobweb duster, nothing else.
    expect(truckKit.requirementsFor('Web Sweep', { serviceKey: 'area_addon_web_sweep' })).toEqual({ lines: ['pest'], promote: new Set(), restrict: { pest: new Set(['cobweb_duster']) } });
    expect(truckKit.requirementsFor('Quarterly Pest Control', { addons: [{ name: 'Web Sweep', serviceKey: 'area_addon_web_sweep' }] }).restrict).toEqual({ pest: null });
    expect(truckKit.serviceLinesFor('Lawn Care — Standard Visit', { serviceKey: 'lawn_standard' })).toEqual(['lawn']);
  });

  test('a pest visit with a fire ant add-on needs the whole pest kit but only the lawn spreader', async () => {
    db.__state.equipment_checklists = [
      CHECKLIST('pest', [{ item: 'B&G 1 gal sprayer (interior)', required: true, kit_key: 'bg_sprayer' }]),
      CHECKLIST('lawn', [{ item: 'LESCO push spreader — calibrated', required: true, kit_key: 'push_spreader' }, { item: 'Soil probe (thatch)', required: true, kit_key: 'soil_probe' }]),
    ];
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    const hold = await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Quarterly Pest Control', addons: [{ name: 'Fire Ant Yard Treatment', serviceKey: 'area_addon_fire_ant_yard', category: 'lawn_care' }] });
    expect(hold.tools).toEqual(['bg_sprayer', 'push_spreader']);
  });

  test('a web sweep visit holds for the duster only', async () => {
    db.__state.equipment_checklists = [CHECKLIST('pest', [
      { item: 'B&G 1 gal sprayer (interior)', required: true, kit_key: 'bg_sprayer' },
      { item: 'Webster duster (cobweb sweep)', required: true, kit_key: 'cobweb_duster' },
    ])];
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Web Sweep', serviceKey: 'area_addon_web_sweep' }))
      .toEqual({ kind: 'tools', status: 'hold', label: 'Truck lacks Webster duster (cobweb sweep)', tools: ['cobweb_duster'] });
    expect((await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Quarterly Pest Control' })).tools).toEqual(['bg_sprayer', 'cobweb_duster']);
  });

  test('booked add-ons bring their own line, on readiness and on Today', async () => {
    expect(truckKit.serviceLinesFor('Quarterly Pest Control', { addons: [{ name: 'Tree & Shrub Care' }, { name: 'Termite Spot Treatment' }] })).toEqual(['pest', 'tree_shrub', 'termite']);
    expect(truckKit.serviceLinesFor('Quarterly Pest Control', { addons: [{ name: 'Waves Assessment' }] })).toEqual(['pest']);
    // Catalog identity picks the add-on's line: the fire ant yard add-on is lawn_care, a spreader job.
    expect(truckKit.serviceLinesFor('Quarterly Pest Control', { addons: [{ name: 'Fire Ant Yard Treatment', serviceKey: 'area_addon_fire_ant_yard', category: 'lawn_care' }] })).toEqual(['pest', 'lawn']);
    expect(truckKit.serviceLinesFor('Fire Ant Yard Treatment', { serviceKey: 'area_addon_fire_ant_yard', serviceCategory: 'lawn_care' })).toEqual(['lawn']);
    // ...and by name alone it is still the spreader job, whatever category a row carries.
    expect(truckKit.serviceLinesFor('Fire Ant Yard Treatment', { serviceCategory: 'inspection' })).toEqual(['lawn']);
    // Specialized lawn add-ons are one-tool jobs, never the whole lawn kit.
    expect(truckKit.requirementsFor('Shell, Rock & Paver Weed Control', { serviceKey: 'area_addon_hardscape_weed', serviceCategory: 'lawn_care' })).toEqual({ lines: ['tree_shrub'], promote: new Set(), restrict: { tree_shrub: new Set(['backpack_sprayer']) } });
    expect(truckKit.requirementsFor('One-Time Bed Weed Control', { serviceKey: 'area_addon_bed_pre_emergent' }).restrict).toEqual({ tree_shrub: new Set(['backpack_sprayer', 'hand_spreader']) });
    expect(truckKit.requirementsFor('Yearly Lawn Insect Preventive', { serviceKey: 'area_addon_lawn_insect_preventive' })).toEqual({ lines: ['lawn'], promote: new Set(), restrict: { lawn: new Set(['push_spreader']) } });
    // A full-kit pest visit with a focused lawn add-on: the whole pest list, only the lawn spreader.
    expect(truckKit.requirementsFor('Quarterly Pest Control', { addons: [{ name: 'Fire Ant Yard Treatment', serviceKey: 'area_addon_fire_ant_yard', category: 'lawn_care' }] }).restrict).toEqual({ pest: null, lawn: new Set(['push_spreader']) });
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    db.__state.equipment.push({ id: '66666666-2222-4333-8444-555555555555', name: 'Flashlight', category: 'tool', status: 'active', assigned_vehicle_id: TRUCK, kit_key: 'flashlight' });
    // The spot treatment add-on brings the termite line AND promotes the foam kit.
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceType: 'Quarterly Pest Control', addons: [{ name: 'Termite Spot Treatment' }] }))
      .toEqual({ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter and Foam drill kit', tools: ['moisture_meter', 'foam_drill_kit'] });
    const today = require('../utils/datetime-et').etDateString(NOW);
    db.__state.scheduled_services = [{ id: 'v1', technician_id: TECH, scheduled_date: today, status: 'confirmed', service_type: 'Quarterly Pest Control' }];
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).gaps).toEqual([]);
    db.__state.scheduled_service_addons = [{ id: 'ad1', scheduled_service_id: 'v1', service_name: 'Termite Spot Treatment', service_key_snapshot: null }];
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).gaps).toEqual([{ serviceId: 'v1', serviceType: 'Quarterly Pest Control', missing: ['Moisture meter', 'Foam drill kit'] }]);
  });

  test('readinessToolIssue: the hold, null (never a throw) on a failed read', async () => {
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    expect(await truckKit.readinessToolIssue({ serviceId: 'v1', technicianId: TECH, serviceType: 'Termite Inspection' })).toEqual(expect.objectContaining({ kind: 'tools', label: 'Truck lacks Moisture meter' }));
    const spy = jest.spyOn(truckKit, 'toolGapIssue').mockRejectedValueOnce(new Error('kit_key column missing'));
    expect(await truckKit.readinessToolIssue({ serviceId: 'v1', technicianId: TECH, serviceType: 'Termite Inspection' })).toBeNull();
    spy.mockRestore();
  });

  test('a combined visit holds for the companion line\'s tools', async () => {
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    db.__state.equipment.push({ id: '66666666-2222-4333-8444-555555555555', name: 'Flashlight', category: 'tool', status: 'active', assigned_vehicle_id: TRUCK, kit_key: 'flashlight' });
    // By line alone the pest checklist is satisfied; by service type the termite meter is a gap.
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'pest' })).toBeNull();
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'pest', serviceType: 'Quarterly Pest + Termite Bait Station' }))
      .toEqual({ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter', tools: ['moisture_meter'] });
    expect(await truckKit.requiredToolsForLines(['pest', 'termite'])).toEqual([
      { kit_key: 'bg_sprayer', label: 'B&G 1 gal sprayer (interior)' }, { kit_key: 'flashlight', label: 'Flashlight' }, { kit_key: 'moisture_meter', label: 'Moisture meter' },
    ]);
  });

  test('requiredToolsForLine keeps only keyed, required items, once per key', async () => {
    expect(await truckKit.requiredToolsForLine('termite')).toEqual([{ kit_key: 'moisture_meter', label: 'Moisture meter' }]);
    expect(await truckKit.requiredToolsForLine('lawn')).toEqual([]);
    expect(await truckKit.requiredToolsForLine(null)).toEqual([]);
  });

  test('a truck with no keyed row is never judged; with keys, a missing or flagged tool is a gap', async () => {
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([]);
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([{ kit_key: 'moisture_meter', label: 'Moisture meter' }]);
    expect(await truckKit.toolGapsForTruck(TRUCK, 'pest')).toEqual([{ kit_key: 'flashlight', label: 'Flashlight' }]);
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([]);
    // Reported missing on the last check: not on the truck until found.
    db.__state.maintenance_alerts.push({ id: 'a1', equipment_id: METER, alert_type: 'tool_missing', status: 'new' });
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([{ kit_key: 'moisture_meter', label: 'Moisture meter' }]);
  });

  test('a truck whose last keyed tool was marked lost is still judged: the lost tool is the gap', async () => {
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'moisture_meter';
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([]);
    db.__state.equipment.find((e) => e.id === METER).status = 'lost';
    expect(await truckKit.toolGapsForTruck(TRUCK, 'termite')).toEqual([{ kit_key: 'moisture_meter', label: 'Moisture meter' }]);
    const today = require('../utils/datetime-et').etDateString(NOW);
    db.__state.scheduled_services = [{ id: 'v1', technician_id: TECH, scheduled_date: today, status: 'confirmed', service_type: 'Termite Inspection' }];
    expect((await truckKit.truckKitStatus(TECH, { now: NOW })).gaps).toEqual([{ serviceId: 'v1', serviceType: 'Termite Inspection', missing: ['Moisture meter'] }]);
  });

  test('toolGapIssue is a hold with a readable label, and nothing without a truck', async () => {
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'termite' })).toEqual({ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter', tools: ['moisture_meter'] });
    db.__state.equipment_checklists.push(CHECKLIST('termite', [{ item: 'Hammer drill', required: true, kit_key: 'hammer_drill' }]));
    expect((await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'termite' })).label).toBe('Truck lacks Moisture meter and Hammer drill');
    db.__state.equipment_checklists.push(CHECKLIST('termite', [{ item: 'Ladder', required: true, kit_key: 'ladder' }]));
    expect((await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'termite' })).label).toBe('Truck lacks 3 tools');
    expect((await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'pest' })).label).toBe('Truck lacks Flashlight');
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'lawn' })).toBeNull();
    seed({ truckAssigned: false });
    expect(await truckKit.toolGapIssue({ technicianId: TECH, serviceLine: 'termite' })).toBeNull();
  });

  test("today's gaps cover the technician's live visits today only, by their service line", async () => {
    const today = require('../utils/datetime-et').etDateString(NOW);
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    db.__state.scheduled_services = [
      { id: 'v1', technician_id: TECH, scheduled_date: today, status: 'confirmed', service_type: 'Termite Inspection' },
      { id: 'v2', technician_id: TECH, scheduled_date: today, status: 'completed', service_type: 'Termite Inspection' },
      { id: 'v3', technician_id: TECH, scheduled_date: '2000-01-01', status: 'confirmed', service_type: 'Termite Inspection' },
      { id: 'v4', technician_id: 'someone-else', scheduled_date: today, status: 'confirmed', service_type: 'Termite Inspection' },
      { id: 'v5', technician_id: TECH, scheduled_date: today, status: 'pending', service_type: 'Quarterly Pest Control' },
      { id: 'v6', technician_id: TECH, scheduled_date: today, status: 'pending', service_type: 'Quarterly Pest + Termite Bait Station' },
      { id: 'v7', technician_id: TECH, scheduled_date: today, status: 'pending', service_type: 'Waves Assessment' },
      { id: 'v8', technician_id: TECH, scheduled_date: today, status: 'pending', service_type: 'Property Review', service_key_snapshot: 'waves_assessment' },
    ];
    const status = await truckKit.truckKitStatus(TECH, { now: NOW });
    expect(status.gaps).toEqual([
      { serviceId: 'v1', serviceType: 'Termite Inspection', missing: ['Moisture meter'] },
      { serviceId: 'v5', serviceType: 'Quarterly Pest Control', missing: ['Flashlight'] },
      { serviceId: 'v6', serviceType: 'Quarterly Pest + Termite Bait Station', missing: ['Flashlight', 'Moisture meter'] },
    ]);
  });

  test('the key vocabulary merges checklist keys (with their text) and keys on rows', async () => {
    db.__state.equipment.find((e) => e.id === SPRAYER).kit_key = 'bg_sprayer';
    db.__state.equipment.find((e) => e.id === METER).kit_key = 'hammer_drill';
    expect(await truckKit.kitKeyVocabulary()).toEqual([
      { kit_key: 'bg_sprayer', label: 'B&G 1 gal sprayer (interior)' },
      { kit_key: 'flashlight', label: 'Flashlight' },
      { kit_key: 'foam_drill_kit', label: 'Foam drill kit' },
      { kit_key: 'hammer_drill', label: 'hammer drill' },
      { kit_key: 'moisture_meter', label: 'Moisture meter' },
    ]);
  });
});
