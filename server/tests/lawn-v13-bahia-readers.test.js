// get_protocol (protocol-reader) under GATE_LAWN_V13: bahia answers with the one lawn program. Gate off, the old note and the bahia track are unchanged.
const protocolsJson = require('../config/protocols.json');
const { getProtocol, normalizeLawnTrack, LAWN_TRACK_ALIASES } = require('../services/protocol-reader');

afterEach(() => { delete process.env.GATE_LAWN_V13; });

describe('gate on', () => {
  beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });

  test.each(['bahia', 'D', 'd_bahia', 'D_Bahia'])('lawn_track %s: the one lawn program', (lawn_track) => {
    const result = getProtocol({ service_type: 'lawn', lawn_track });
    expect(result.protocol).toBe(getProtocol({ service_type: 'lawn', lawn_track: 'st_augustine' }).protocol);
    // The recipe is shared, so the answer still names the grass and what its label leaves out.
    expect(result.grass).toBe('bahia');
    expect(result.product_warnings.join(' ')).toMatch(/Celsius WG: NOT labeled for Bahiagrass.*Use Three-Way.*Blindside: NOT labeled/s);
    expect(getProtocol({ service_type: 'lawn', lawn_track: 'st_augustine' })).not.toHaveProperty('product_warnings');
    expect(result).not.toHaveProperty('no_program');
  });

  test('an unknown track lists the tracks and says every grass runs the one program', () => {
    const result = getProtocol({ service_type: 'lawn', lawn_track: 'nope' });
    expect(result.available_tracks).toEqual(['st_augustine', 'bermuda', 'zoysia']);
    expect(result.note).toContain('st_augustine, bermuda, zoysia');
    expect(result.note).toMatch(/Every grass, Bahia included, runs the one lawn program/);
  });

  test('the other tracks still resolve', () => {
    for (const lawn_track of ['st_augustine', 'bermuda', 'zoysia', 'C1']) expect(getProtocol({ service_type: 'lawn', lawn_track }).protocol).toBeDefined();
  });

  test('the aliases stay in the table for the old program', () => {
    expect(LAWN_TRACK_ALIASES).toMatchObject({ d: 'bahia', d_bahia: 'bahia' });
  });
});

describe('gate off', () => {
  test('bahia and its aliases resolve to the old bahia track, and the note is the old text', () => {
    expect(normalizeLawnTrack('D')).toBe('bahia');
    expect(getProtocol({ service_type: 'lawn', lawn_track: 'bahia' }).protocol).toBe(protocolsJson.lawn.bahia);
    expect(getProtocol({ service_type: 'lawn', lawn_track: 'bahia' })).not.toHaveProperty('product_warnings');
    const unknown = getProtocol({ service_type: 'lawn', lawn_track: 'nope' });
    expect(unknown.available_tracks).toEqual(Object.keys(protocolsJson.lawn));
    expect(unknown.note).toBe('Specify st_augustine, bermuda, zoysia, or bahia (legacy A/B = St. Augustine, C1 = Bermuda, C2 = Zoysia, D = Bahia).');
  });
});

// loadCustomerGrassContext / resolveTrackKey feed the pre-visit brief, the live assessment and the
// service report context: the lawn's identity never follows the gate.
describe('resolveTrackKey and loadCustomerGrassContext', () => {
  const { resolveTrackKey, loadCustomerGrassContext } = require('../services/lawn-grass-context');
  const fakeKnex = (profile, customer = {}) => (table) => {
    const rows = table === 'customer_turf_profiles' ? [profile].filter(Boolean) : [customer];
    const b = { where: () => b, first: () => Promise.resolve(rows[0] || null), catch: () => b };
    b.then = (resolve) => Promise.resolve(rows[0] || null).then(resolve);
    return b;
  };
  const CONFLICTS = [
    ['bahia', 'st_augustine'], ['st_augustine', 'bahia'], ['bahia', 'zoysia'], ['bermuda', 'bahia'], ['bahia', null], [null, 'bahia'], ['bahia', 'bahia'],
  ];

  // Track identity (historical and report readers) does not follow the gate.
  test.each(CONFLICTS)('gate on: grass_type %s with track_key %s keeps its identity', async (grass_type, track_key) => {
    process.env.GATE_LAWN_V13 = 'true';
    const identity = resolveTrackKey(track_key, grass_type);
    const gateOff = (() => { delete process.env.GATE_LAWN_V13; const v = resolveTrackKey(track_key, grass_type); process.env.GATE_LAWN_V13 = 'true'; return v; })();
    expect(identity).toBe(gateOff);
    const ctx = await loadCustomerGrassContext('cust-1', fakeKnex({ grass_type, track_key, active: true }));
    expect(ctx.trackKey).toBe(identity);
  });

  test('gate on: other grass is unaffected, and a mixed lawn still has no track of its own', async () => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(resolveTrackKey('zoysia', 'zoysia')).toBe('zoysia');
    expect(resolveTrackKey(null, 'st_augustine')).toBe('st_augustine');
    expect(resolveTrackKey(null, 'mixed')).toBeNull();
  });

  test('gate off: the old resolution (the explicit track key wins, bahia is a track)', () => {
    expect(resolveTrackKey('st_augustine', 'bahia')).toBe('st_augustine');
    expect(resolveTrackKey(null, 'bahia')).toBe('bahia');
  });
});
