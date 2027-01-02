/**
 * Settings → Advanced → Features reads GET /api/admin/settings/gates. The page
 * used to read gates from the public /api/health reply, which stopped carrying
 * them in #2853, so the tab sat empty and every cron badge read "Off". This
 * pins the replacement: owner-only, one row per catalogue GATE_ variable with
 * what it is set to now, never a value that is not a plain switch word or a
 * timestamp, and no claim about whether the feature runs.
 */
const express = require('express');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/google-business', () => ({}));
jest.mock('../services/linkedin', () => ({}));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn() }));
// In-memory ib_pending_actions with the real claim's one-use semantics: a card
// is claimed once, by the admin who opened it (claimForConfirm's UPDATE ...
// WHERE status = 'pending').
jest.mock('../services/intelligence-bar/pending-actions', () => {
  const rows = new Map();
  let seq = 0;
  return {
    _rows: rows,
    createPendingAction: jest.fn(async ({ toolName, params, requestedBy, context = null }) => {
      const row = { id: `pa-${++seq}`, tool_name: toolName, params, requested_by: String(requestedBy), context, status: 'pending' };
      rows.set(row.id, row);
      return row;
    }),
    getPendingRow: jest.fn(async (id, requestedBy) => {
      const row = rows.get(id);
      return row && row.requested_by === String(requestedBy) ? { ...row } : null;
    }),
    claimForConfirm: jest.fn(async (id, requestedBy, { requiredContext = null } = {}) => {
      const row = rows.get(id);
      if (!row) return { error: 'not_found' };
      if (row.requested_by !== String(requestedBy)) return { error: 'actor_mismatch' };
      if (row.status !== 'pending') return { error: 'already_used' };
      if (requiredContext && row.context !== requiredContext) return { error: 'context_mismatch' };
      row.status = 'confirmed';
      return { action: { ...row } };
    }),
    recordResult: jest.fn(async () => true),
  };
});
jest.mock('../services/intelligence-bar/ops-tools', () => ({
  executeOpsTool: jest.fn(),
  // Returns the outcome it records, like the real helper.
  recordGateFlipAudit: jest.fn(async ({ result }) => (result?.success ? 'written' : result?.preview_changed ? 'target_changed' : 'refused')),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const role = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!role) return res.status(401).json({ error: 'Admin authentication required' });
    req.techRole = role;
    req.technicianId = req.headers['x-tech-id'] || 'tech-1';
    req.technician = { id: req.technicianId, email: req.headers['x-email'] || '' };
    return next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const featureGates = require('../config/feature-gates');
const { listGates, activeRestartBlackoutWindow } = require('../services/gate-list');
const auditLog = require('../services/audit-log');

let server;
let base;
beforeAll(async () => {
  const a = express();
  a.use(express.json());
  a.use('/api/admin/settings', require('../routes/admin-settings'));
  server = a.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const get = (role) => fetch(`${base}/api/admin/settings/gates`, role ? { headers: { Authorization: `Bearer ${role}` } } : {});

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const row = (name) => listGates().find((g) => g.name === name);

describe('readsOn follows each gate\'s own parser (codex #7732)', () => {
  test('a strict gate is on only for exactly "true"; a gateEnvValue gate also takes 1 / on', () => {
    const catalog = featureGates.knownGateCatalog();
    expect(catalog.get('GATE_STAFF_GOOGLE_SIGNIN').reader).toBe('strict');
    for (const [value, on] of [['true', true], ['on', false], ['1', false], ['TRUE', false], [' true ', false], [undefined, false]]) {
      withEnv({ GATE_STAFF_GOOGLE_SIGNIN: value }, () => expect(row('GATE_STAFF_GOOGLE_SIGNIN').readsOn).toBe(on));
    }
    expect(catalog.get('GATE_LLM_DISPATCH_METRICS').reader).toBe('loose');
    for (const [value, on] of [['true', true], ['on', true], ['1', true], ['TRUE', true], ['false', false]]) {
      withEnv({ GATE_LLM_DISPATCH_METRICS: value }, () => expect(row('GATE_LLM_DISPATCH_METRICS').readsOn).toBe(on));
    }
    // A gate whose readers all live outside feature-gates.js: the catalogue
    // sees no reader evidence there, but every real reader is gateEnvValue.
    expect(catalog.get('GATE_CUSTOMER_APP_NOTIFICATIONS').reader).toBe('strict');
    for (const [value, on] of [['on', true], ['1', true], ['TRUE', true], ['false', false]]) {
      withEnv({ GATE_CUSTOMER_APP_NOTIFICATIONS: value }, () => expect(row('GATE_CUSTOMER_APP_NOTIFICATIONS').readsOn).toBe(on));
    }
  });

  test('unconditional default-ON (!== "false") gates read true when unset and false when "false"', () => {
    for (const [value, on] of [[undefined, true], ['true', true], ['false', false]]) {
      withEnv({ GATE_LINK_LIBRARY_SYNC: value }, () => expect(row('GATE_LINK_LIBRARY_SYNC').readsOn).toBe(on));
    }
  });

  test('the lifecycle tag in the gate index is never shown as a description', () => {
    const gates = listGates();
    expect(gates.filter((g) => /^\[(permanent|rollout)\]/.test(g.description || '')).map((g) => g.name)).toEqual([]);
    expect(gates.some((g) => g.description === null)).toBe(true);
  });

  test('a gate read only as === "false" is on until turned off', () => {
    withEnv({ GATE_FACTCHECK: undefined }, () => expect(row('GATE_FACTCHECK').readsOn).toBe(true));
    withEnv({ GATE_FACTCHECK: 'false' }, () => expect(row('GATE_FACTCHECK').readsOn).toBe(false));
  });

  // A switch writes 'true' or 'false'. On a gate with modes that skips the
  // shadow or pilot step, or writes a value its reader ignores.
  test('no gate whose description lists modes gets an on/off switch', () => {
    expect(listGates().filter((g) => g.flippable && /\bmodes: /.test(g.description)).map((g) => g.name)).toEqual([]);
  });

  test('non-kill-switch *_OFF gates are not falsely marked inverted', () => {
    expect(row('GATE_PAYROLL_TIME_OFF').inverted).toBe(false);
    expect(row('GATE_IB_STAFF_AUTOPAY_OFF').inverted).toBe(false);
  });
});

describe('mode and version-number gates', () => {
  test('a mode word or a pinned version is shown; anything else stays hidden', () => {
    for (const [name, value] of [
      ['GATE_ALERT_CATALOG', 'watch'], ['GATE_ONE_BREATH_CLOSEOUT', 'pilot'], ['GATE_SCHEDULING_CAPACITY', 'plan'],
      ['GATE_TRUCK_CLOCK_IN', 'start'], ['GATE_ASK_WAVES_JEV_CHECK', 'enforce'], ['GATE_CALL_CONFERENCE_PATH', 'test'],
      ['GATE_SMS_VOICE_PROFILE_PIN', '161'],
    ]) {
      withEnv({ [name]: value }, () => expect(row(name)).toMatchObject({ set: true, value }));
    }
    // A number on a gate that does not take one could be a code or an id.
    withEnv({ GATE_ALERT_CATALOG: '4821' }, () => expect(row('GATE_ALERT_CATALOG')).toMatchObject({ set: true, value: null }));
    withEnv({ GATE_SMS_VOICE_PROFILE_PIN: 'v161' }, () => expect(row('GATE_SMS_VOICE_PROFILE_PIN')).toMatchObject({ set: true, value: null }));
  });

  test('a live mode reads as on; record-only, test and invalid values read as off', () => {
    for (const [name, value, on] of [
      ['GATE_ALERT_CATALOG', 'watch', true], ['GATE_ONE_BREATH_CLOSEOUT', 'pilot', true], ['GATE_TRUCK_CLOCK_IN', 'start', true],
      ['GATE_SERVICE_LINE_MAP', 'live', true], ['GATE_REVIEW_AUTO_REPLY', 'auto', true], ['GATE_VISIT_ACCESS_FLAGS', 'on', true],
      ['GATE_ASK_WAVES_JEV_CHECK', 'enforce', true], ['GATE_CALL_CONFERENCE_PATH', 'true', true], ['GATE_SMS_VOICE_PROFILE_PIN', '161', true],
      ['GATE_SERVICE_LINE_MAP', 'shadow', false], ['GATE_TRUCK_CLOCK_IN', 'shadow', false], ['GATE_SMS_UNANSWERED_REPLY', 'shadow', false],
      ['GATE_CALL_CONFERENCE_PATH', 'test', false], ['GATE_SERVICE_LINE_MAP', 'off', false], ['GATE_SERVICE_LINE_MAP', undefined, false],
      ['GATE_SERVICE_LINE_MAP', '', false], ['GATE_TRUCK_CLOCK_IN', 'true', false], ['GATE_SMS_VOICE_PROFILE_PIN', '0', false],
    ]) {
      withEnv({ [name]: value }, () => expect({ name, value, on: row(name).readsOn }).toEqual({ name, value, on }));
    }
  });

  // capacityEnabled() reads 'plan' as off, so a gate that needs capacity mode
  // does nothing under it and its warning must stay.
  test('GATE_SCHEDULING_CAPACITY=plan reads the way the capacity check reads it', () => {
    const { capacityEnabled } = require('../services/scheduling/policy');
    for (const value of ['plan', 'true', 'off', undefined]) {
      withEnv({ GATE_SCHEDULING_CAPACITY: value }, () => expect(row('GATE_SCHEDULING_CAPACITY').readsOn).toBe(capacityEnabled()));
    }
  });
});

describe('plain names', () => {
  const names = Object.entries(require('../config/gate-names.json'));

  test('each is short, unlike the others and free of code words', () => {
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names.map(([, [label]]) => label.toLowerCase())).size).toBe(names.length);
    for (const [name, [label, text]] of names) {
      expect([name, label.length > 0 && label.length <= 42]).toEqual([name, true]);
      expect([name, text === '' || (text.length <= 130 && text.endsWith('.'))]).toEqual([name, true]);
      expect(`${name}: ${/GATE_|_|\.js\b|\b(?:SMS|cron|backfill|payload|endpoint|LLM)\b/i.test(`${label} ${text}`)}`).toBe(`${name}: false`);
    }
  });

  test('the list carries the plain name, and a gate without one still lists', () => {
    const [name, [label, text]] = names.find(([, [, sentence]]) => sentence);
    process.env.GATE_NOT_NAMED_YET = 'true';
    try {
      const gates = listGates();
      expect(gates.find((g) => g.name === name)).toMatchObject({ label, summary: text });
      expect(gates.find((g) => g.name === 'GATE_NOT_NAMED_YET')).toMatchObject({ label: null, summary: null });
    } finally {
      delete process.env.GATE_NOT_NAMED_YET;
    }
  });
});

describe('a mode gate', () => {
  test.each([
    ['GATE_AUTOPAY_HOLD_TIMEOUT', 'charge', true], ['GATE_AUTOPAY_HOLD_TIMEOUT', 'shadow', false],
    ['GATE_LSA_GAP_FILL', 'restore', true], ['GATE_LSA_GAP_FILL', 'true', true],
    ['GATE_ESTIMATE_ACCEPTANCE_TERMS', 'required', true],
    ['GATE_CALL_MOVE_AGENT', 'live', true], ['GATE_CALL_MOVE_AGENT', 'true', false],
    ['GATE_SMS_PROMPT_AUTOPROMOTE', 'true', true], ['GATE_SMS_PROMPT_AUTOPROMOTE', 'observe', false],
  ])('%s=%s shows its word and reads on: %s', (name, value, readsOn) => {
    const before = process.env[name];
    process.env[name] = value;
    try {
      expect(listGates().find((g) => g.name === name)).toMatchObject({ value, readsOn, flippable: false });
    } finally {
      if (before === undefined) delete process.env[name]; else process.env[name] = before;
    }
  });
});

describe('row summary', () => {
  const { summarizeGateDescription } = require('../services/gate-list');

  test('drops who approved it, code references and how it is read, and keeps what it does', () => {
    expect(summarizeGateDescription(
      'owner 2026-11-04, "yes: go" (page 12): a card on the Team tab shows the week (services/week-card.js weekCard()). '
      + 'It lists open days. Read at call time via weekCardLive(), strict \'true\', dark by default. Kill = unset.',
    )).toBe('A card on the Team tab shows the week. It lists open days.');
    expect(summarizeGateDescription('modes: off | shadow | true; Lawn note, owner 2026-10-08, "ok go": the note moves up.'))
      .toBe('Lawn note: the note moves up.');
  });

  test('a one-line description is its own summary', () => {
    expect(summarizeGateDescription('enable real SMS sending')).toBe('enable real SMS sending');
    expect(summarizeGateDescription(null)).toBeNull();
  });

  test('every real description gets a short summary and keeps its full text', () => {
    const catalog = featureGates.knownGateCatalog();
    const described = listGates().filter((g) => g.description);
    expect(described.length).toBeGreaterThan(400);
    for (const g of described) {
      expect(g.summary.length).toBeGreaterThan(0);
      expect(g.summary.length).toBeLessThanOrEqual(220);
      expect(g.summary === g.description || /[.!?…]$/.test(g.summary)).toBe(true);
      expect(g.summary).not.toMatch(/^owner 20|read at call time via/i);
      if (catalog.get(g.name)?.description) expect(g.description).toBe(catalog.get(g.name).description);
    }
  });
});

describe('flipStatus', () => {
  test('flippable = a described on/off gate; everything else says why it is Railway-only', () => {
    const { flipStatus } = require('../services/gate-list');
    const catalog = featureGates.knownGateCatalog();
    expect(flipStatus('GATE_LLM_DISPATCH_METRICS', catalog.get('GATE_LLM_DISPATCH_METRICS')).flippable).toBe(true);
    expect(flipStatus('GATE_SETTINGS_GATE_FLIP', catalog.get('GATE_SETTINGS_GATE_FLIP'))).toMatchObject({ flippable: false });
    expect(flipStatus('GATE_REVIEW_AUTO_REPLY', catalog.get('GATE_REVIEW_AUTO_REPLY')).notFlippableReason).toMatch(/mode/);
    expect(flipStatus('GATE_NOT_IN_CATALOGUE', undefined).notFlippableReason).toMatch(/catalogue/);
    expect(flipStatus('GATE_X', { kind: 'boolean', boolean: true, description: null }).notFlippableReason).toMatch(/No description/);
  });

  test('critical security and runtime core gates are never flippable from Settings UI', () => {
    const core = [
      'GATE_ADMIN_MFA',
      'GATE_ADMIN_MFA_ENFORCE',
      'GATE_STAFF_DEFAULT_DENY',
      'GATE_STAFF_GOOGLE_SIGNIN',
      'GATE_TECH_LOGIN_PRIVACY',
      'GATE_TECH_STAFF_GUARDS',
      'GATE_CONTACT_LOGIN_HOLDER_ONLY',
      'GATE_CRON_JOBS',
    ];
    for (const name of core) {
      expect(row(name)).toMatchObject({
        flippable: false,
        notFlippableReason: 'Core security and runtime switches must be changed directly in Railway.',
      });
    }
  });
});

describe('activeRestartBlackoutWindow', () => {
  test('detects all three ET production restart blackout windows and returns null outside them', () => {
    // EST (UTC-5) in November:
    // 4:00 AM ET daily = 09:00 UTC -> active (3:50-4:20 AM ET)
    expect(activeRestartBlackoutWindow(new Date('2026-11-29T09:00:00Z'))).toMatchObject({
      active: true,
      key: 'night_dispatch',
    });
    // 9:00 AM ET daily = 14:00 UTC -> active (8:40-9:40 AM ET)
    expect(activeRestartBlackoutWindow(new Date('2026-11-29T14:00:00Z'))).toMatchObject({
      active: true,
      key: 'morning_content',
    });
    // Monday 2026-11-30 6:50 AM ET = 11:50 UTC -> active (6:40-7:15 AM ET Mondays)
    expect(activeRestartBlackoutWindow(new Date('2026-11-30T11:50:00Z'))).toMatchObject({
      active: true,
      key: 'monday_watering',
    });
    // Tuesday 2026-12-01 6:50 AM ET = 11:50 UTC -> NOT active (Monday-only window)
    expect(activeRestartBlackoutWindow(new Date('2026-12-01T11:50:00Z'))).toBeNull();
    // 1:00 PM ET = 18:00 UTC -> NOT active
    expect(activeRestartBlackoutWindow(new Date('2026-11-29T18:00:00Z'))).toBeNull();
  });
});

describe('GET /api/admin/settings/gates', () => {
  test('refuses a signed-out caller and a non-admin role', async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get('technician')).status).toBe(403);
  });

  test('returns one no-store row per catalogue gate', async () => {
    const res = await get('admin');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.gates.length).toBe(listGates().length);
    expect(Object.keys(body.gates[0]).sort()).toEqual(['description', 'flippable', 'inverted', 'label', 'name', 'notFlippableReason', 'readByCode', 'readsOn', 'set', 'summary', 'takesMode', 'value']);
    expect(body.flipAvailable).toBe(false);
  });
});

describe('flip a gate from Settings → Features (GATE_SETTINGS_GATE_FLIP)', () => {
  const ops = require('../services/intelligence-bar/ops-tools');
  const OWNER = 'contact@wavespestcontrol.com';
  const FLIPPABLE = () => listGates().find((g) => g.flippable).name;
  const post = (path, body, { role = 'admin', email = OWNER, techId = 'tech-1' } = {}) => fetch(`${base}/api/admin/settings${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${role}`, 'x-email': email, 'x-tech-id': techId, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const previewResult = (name, value) => ({
    preview: true, gate: name, controls: 'what it does', current_value: 'unset', new_value: value,
    inverted: false, meaning: 'm', redeploy_notice: 'restarts',
    target: { service_id: 'svc', environment_id: 'env' }, prior_kind: 'unset', prior_value: null, prior_value_digest: null,
  });
  let saved;
  beforeEach(() => {
    // Pin wall-clock to a non-blackout instant (1:00 PM ET) so flip tests never flake
    // if CI runs during an ET restart blackout window.
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: new Date('2026-11-29T18:00:00Z'),
    });
    saved = { gate: process.env.GATE_SETTINGS_GATE_FLIP, secret: process.env.JWT_SECRET, emails: process.env.IB_FULL_ACCESS_EMAILS };
    process.env.GATE_SETTINGS_GATE_FLIP = 'true';
    process.env.JWT_SECRET = 'test-secret';
    delete process.env.IB_FULL_ACCESS_EMAILS;
    ops.executeOpsTool.mockReset();
    ops.recordGateFlipAudit.mockClear();
    auditLog.recordAuditEvent.mockClear();
  });
  afterEach(() => {
    jest.useRealTimers();
    for (const [k, env] of [['gate', 'GATE_SETTINGS_GATE_FLIP'], ['secret', 'JWT_SECRET'], ['emails', 'IB_FULL_ACCESS_EMAILS']]) {
      if (saved[k] === undefined) delete process.env[env]; else process.env[env] = saved[k];
    }
  });

  test('gate off: the page stays read-only and both routes answer 404', async () => {
    delete process.env.GATE_SETTINGS_GATE_FLIP;
    const body = await (await fetch(`${base}/api/admin/settings/gates`, { headers: { Authorization: 'Bearer admin', 'x-email': OWNER } })).json();
    expect(body.flipAvailable).toBe(false);
    expect((await post(`/gates/${FLIPPABLE()}/preview`, { value: 'true' })).status).toBe(404);
    expect((await post(`/gates/${FLIPPABLE()}/commit`, { pendingActionId: 'pa-x' })).status).toBe(404);
    expect(ops.executeOpsTool).not.toHaveBeenCalled();
  });

  test('switches show for the owner login only; another admin gets 403', async () => {
    const owner = await (await fetch(`${base}/api/admin/settings/gates`, { headers: { Authorization: 'Bearer admin', 'x-email': OWNER } })).json();
    const office = await (await fetch(`${base}/api/admin/settings/gates`, { headers: { Authorization: 'Bearer admin', 'x-email': 'office@example.com' } })).json();
    expect([owner.flipAvailable, office.flipAvailable]).toEqual([true, false]);
    expect((await post(`/gates/${FLIPPABLE()}/preview`, { value: 'true' }, { email: 'office@example.com' })).status).toBe(403);
  });

  test('refuses a gate that cannot be flipped here, with the reason the row shows', async () => {
    for (const name of ['GATE_SETTINGS_GATE_FLIP', 'GATE_REVIEW_AUTO_REPLY']) {
      const res = await post(`/gates/${name}/preview`, { value: 'true' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(row(name).notFlippableReason);
    }
    expect(ops.executeOpsTool).not.toHaveBeenCalled();
  });

  test('preview → commit writes exactly the previewed change, asks for the typed name to turn on, and audits it', async () => {
    const name = FLIPPABLE();
    ops.executeOpsTool.mockResolvedValueOnce(previewResult(name, 'true'));
    const preview = await (await post(`/gates/${name}/preview`, { value: 'true' })).json();
    expect(ops.executeOpsTool).toHaveBeenLastCalledWith('set_railway_gate', { gate_name: name, value: 'true' }, { fromSettings: true, allowBlackoutPreview: true });
    expect(preview).toMatchObject({ gate: name, newValue: 'true', requireTypedName: true });

    const noName = await post(`/gates/${name}/commit`, { pendingActionId: preview.pendingActionId, confirmName: 'GATE_WRONG' });
    expect(noName.status).toBe(400);

    ops.executeOpsTool.mockResolvedValueOnce({ success: true, gate: name, value: 'true', redeploy_notice: 'r' });
    const res = await post(`/gates/${name}/commit`, { pendingActionId: preview.pendingActionId, confirmName: name });
    expect(res.status).toBe(200);
    expect(ops.executeOpsTool).toHaveBeenLastCalledWith('set_railway_gate', expect.objectContaining({
      confirmed: true,
      _verified_railway_gate_name: name,
      _verified_railway_gate_value: 'true',
      _verified_railway_service_id: 'svc',
      _verified_railway_environment_id: 'env',
      _verified_railway_gate_prior_kind: 'unset',
    }), { fromSettings: true, blackoutOverrideReason: null });
    expect(ops.recordGateFlipAudit).toHaveBeenCalledWith(expect.objectContaining({ via: 'settings_page', gate: name, value: 'true', actorId: 'tech-1' }));
  });

  test('turning off is one click (no typed name)', async () => {
    const name = FLIPPABLE();
    ops.executeOpsTool.mockResolvedValueOnce(previewResult(name, 'false'));
    const preview = await (await post(`/gates/${name}/preview`, { value: 'false' })).json();
    expect(preview.requireTypedName).toBe(false);
    ops.executeOpsTool.mockResolvedValueOnce({ success: true, gate: name, value: 'false' });
    expect((await post(`/gates/${name}/commit`, { pendingActionId: preview.pendingActionId })).status).toBe(200);
  });

  test('a card is used once: a repeated or concurrent confirm writes nothing more (codex #7732)', async () => {
    const name = FLIPPABLE();
    ops.executeOpsTool.mockResolvedValueOnce(previewResult(name, 'false'));
    const { pendingActionId } = await (await post(`/gates/${name}/preview`, { value: 'false' })).json();
    ops.executeOpsTool.mockResolvedValue({ success: true, gate: name, value: 'false' });
    const statuses = (await Promise.all([1, 2, 3].map(() => post(`/gates/${name}/commit`, { pendingActionId })))).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    expect((await post(`/gates/${name}/commit`, { pendingActionId })).status).toBe(409);
    expect(ops.executeOpsTool.mock.calls.filter(([, input]) => input.confirmed === true)).toHaveLength(1);
  });

  test("an unknown card, another admin's card or another gate's card writes nothing", async () => {
    const name = FLIPPABLE();
    ops.executeOpsTool.mockResolvedValueOnce(previewResult(name, 'false'));
    const { pendingActionId } = await (await post(`/gates/${name}/preview`, { value: 'false' })).json();
    ops.executeOpsTool.mockClear();
    const other = listGates().filter((g) => g.flippable)[1].name;
    for (const [path, payload, opts] of [
      [`/gates/${name}/commit`, { pendingActionId: 'pa-unknown' }, {}],
      [`/gates/${name}/commit`, { pendingActionId }, { techId: 'tech-2' }],
      [`/gates/${other}/commit`, { pendingActionId }, {}],
    ]) {
      expect((await post(path, payload, opts)).status).toBe(409);
    }
    expect(ops.executeOpsTool).not.toHaveBeenCalled();
    // None of those used the card up: the right admin can still confirm it.
    ops.executeOpsTool.mockResolvedValueOnce({ success: true, gate: name, value: 'false' });
    expect((await post(`/gates/${name}/commit`, { pendingActionId })).status).toBe(200);
  });

  test('refuses an IB-created gate card (wrong context) without consuming it', async () => {
    const PendingActions = require('../services/intelligence-bar/pending-actions');
    const name = FLIPPABLE();
    const ibCard = await PendingActions.createPendingAction({
      toolName: 'set_railway_gate',
      params: { _verified_railway_gate_name: name, _verified_railway_gate_value: 'false', _verified_railway_service_id: 'svc', _verified_railway_environment_id: 'env', _verified_railway_gate_prior_kind: 'unset' },
      requestedBy: 'tech-1',
      context: 'dashboard',
    });
    const res = await post(`/gates/${name}/commit`, { pendingActionId: ibCard.id });
    expect(res.status).toBe(409);
    expect(PendingActions._rows.get(ibCard.id).status).toBe('pending');
    expect(ops.executeOpsTool).not.toHaveBeenCalled();
  });

  test('refuses core security gates on /preview before creating a pending card', async () => {
    for (const name of ['GATE_ADMIN_MFA', 'GATE_STAFF_DEFAULT_DENY', 'GATE_CRON_JOBS']) {
      const res = await post(`/gates/${name}/preview`, { value: 'false' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('Core security and runtime switches must be changed directly in Railway.');
    }
    expect(ops.executeOpsTool).not.toHaveBeenCalled();
  });

  test('surfaces active ET blackout window on /preview, blocks /commit without override, and audits explicit override', async () => {
    jest.setSystemTime(new Date('2026-11-29T09:05:00Z')); // 4:05 AM ET daily window
    const name = FLIPPABLE();
    ops.executeOpsTool.mockResolvedValueOnce(previewResult(name, 'false'));
    const preview = await (await post(`/gates/${name}/preview`, { value: 'false' })).json();
    expect(preview.blackoutWindow).toMatchObject({ active: true, key: 'night_dispatch' });

    const blocked = await post(`/gates/${name}/commit`, { pendingActionId: preview.pendingActionId });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: 'blackout_window', blackoutWindow: { active: true, key: 'night_dispatch' } });

    const missingReason = await post(`/gates/${name}/commit`, {
      pendingActionId: preview.pendingActionId,
      overrideBlackout: true,
      overrideReason: '   ',
    });
    expect(missingReason.status).toBe(409);
    expect(ops.executeOpsTool.mock.calls.filter(([, input]) => input.confirmed === true)).toHaveLength(0);

    // Card was NOT burned by the blackout rejection; explicit override + reason succeeds and audits.
    ops.executeOpsTool.mockResolvedValueOnce({ success: true, gate: name, value: 'false' });
    const overridden = await post(`/gates/${name}/commit`, {
      pendingActionId: preview.pendingActionId,
      overrideBlackout: true,
      overrideReason: 'Emergency rollback of stuck worker',
    });
    expect(overridden.status).toBe(200);
    expect(auditLog.recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'settings.gate_flip.blackout_override',
      resource_type: 'railway_gate',
      metadata: expect.objectContaining({
        gate: name,
        blackoutWindow: 'night_dispatch',
        overrideReason: 'Emergency rollback of stuck worker',
      }),
    }));
  });
});

describe('GET /api/admin/settings/google/callback OAuth hardening', () => {
  test('redirects cleanly to gbpOAuth=error without reflecting HTML/XSS on denied, missing code, or invalid state', async () => {
    const cases = [
      '/api/admin/settings/google/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C/script%3E',
      '/api/admin/settings/google/callback',
      '/api/admin/settings/google/callback?code=abc&state=%3Cimg%20src=x%20onerror=alert(1)%3E',
    ];
    for (const url of cases) {
      const res = await fetch(`${base}${url}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      const loc = res.headers.get('location') || '';
      expect(loc).toContain('/admin/settings?tab=integrations&gbpOAuth=error');
      const body = await res.text();
      expect(body).not.toContain('<script>');
      expect(body).not.toContain('onerror=');
    }
  });
});

describe('the first look after a release', () => {
  // Every gate used to search its files again: thousands of searches, over a second with the whole server held.
  test('reads each source file once, a few at a time, and lets other requests in between', async () => {
    const fs = require('fs');
    const before = listGates();
    const read = jest.spyOn(fs, 'readFileSync');
    const turns = [];
    let running = true;
    const tick = () => { turns.push(read.mock.calls.length); if (running) setImmediate(tick); };
    try {
      let fresh;
      jest.isolateModules(() => { fresh = require('../services/gate-list'); });
      read.mockClear();
      setImmediate(tick);
      await fresh.prepareGateList();
      running = false;
      const files = read.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith('.js'));
      const readers = files.filter((file) => !file.endsWith('feature-gates.js'));
      expect(readers.length).toBeGreaterThan(200);
      expect(new Set(readers).size).toBe(readers.length);
      expect(Math.max(...turns.map((count, i) => count - (turns[i - 1] || 0)))).toBeLessThanOrEqual(12);
      read.mockClear();
      expect(fresh.listGates()).toEqual(before);
      expect(read).not.toHaveBeenCalled();
    } finally {
      running = false;
      read.mockRestore();
    }
  });

  test('a reader is still told apart by how it compares the value', () => {
    const { readsOnFor } = require('../services/gate-list');
    const kinds = { strict: 'GATE_STAFF_GOOGLE_SIGNIN', loose: 'GATE_LLM_DISPATCH_METRICS' };
    for (const [value, strict, loose] of [['true', true, true], ['on', false, true], [undefined, false, false]]) {
      withEnv({ [kinds.strict]: value, [kinds.loose]: value }, () => {
        expect(readsOnFor(kinds.strict)).toBe(strict);
        expect(readsOnFor(kinds.loose)).toBe(loose);
      });
    }
  });
});

describe('listGates', () => {
  test('lists every gate the code reads (docs/gate-index.md), once each', () => {
    const names = listGates().map((g) => g.name);
    expect(new Set(names).size).toBe(names.length);
    const indexed = [...require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'docs', 'gate-index.md'), 'utf8')
      .matchAll(/^- `(GATE_[A-Z0-9_]+)`/gm)].map((m) => m[1]);
    const retired = featureGates.RETIRED_GATES;
    for (const name of indexed) expect(names.includes(name)).toBe(!retired.has(name));
    // Readers outside feature-gates.js are included.
    expect(row('GATE_PREVISIT_BRIEF')).toMatchObject({ readByCode: true });
  });

  test('a GATE_ variable set in the environment but read by no code is listed as such', () => {
    withEnv({ GATE_ZZ_NOT_READ_ANYWHERE: 'true' }, () => {
      expect(row('GATE_ZZ_NOT_READ_ANYWHERE')).toMatchObject({ set: true, value: 'true', readByCode: false });
    });
  });

  test('call-time-only gates are listed; retired gates and non-GATE variables are not', () => {
    expect(row('GATE_ADMIN_MFA')).toBeDefined();
    expect(row('GATE_PORTAL_GLASS')).toBeUndefined();
    expect(listGates().every((g) => /^GATE_/.test(g.name))).toBe(true);
  });

  test('reports the setting exactly: unset, a switch word, a timestamp', () => {
    withEnv({ GATE_CRON_JOBS: undefined }, () => expect(row('GATE_CRON_JOBS')).toMatchObject({ set: false, value: null }));
    withEnv({ GATE_CRON_JOBS: 'true' }, () => expect(row('GATE_CRON_JOBS')).toMatchObject({ set: true, value: 'true' }));
    withEnv({ GATE_REVIEW_AUTO_REPLY: 'shadow' }, () => expect(row('GATE_REVIEW_AUTO_REPLY').value).toBe('shadow'));
    withEnv({ GATE_SMS_OPERATIONAL_ACTIONS_SINCE: '2026-10-01T00:00:00Z' }, () => {
      expect(row('GATE_SMS_OPERATIONAL_ACTIONS_SINCE').value).toBe('2026-10-01T00:00:00Z');
    });
  });

  test('an empty value is a setting, not an absent variable', () => {
    withEnv({ GATE_CRON_JOBS: '' }, () => expect(row('GATE_CRON_JOBS')).toMatchObject({ set: true, value: '' }));
  });

  test('keeps stray spaces so a malformed setting is visible', () => {
    withEnv({ GATE_CRON_JOBS: ' true ' }, () => expect(row('GATE_CRON_JOBS')).toMatchObject({ set: true, value: ' true ' }));
  });

  test('withholds any other value', () => {
    withEnv({ GATE_ADMIN_MFA: '+19415550100,+19415550101' }, () => {
      expect(row('GATE_ADMIN_MFA')).toMatchObject({ set: true, value: null });
    });
  });

  test('makes no claim about whether a feature runs', () => {
    // GATE_ADMIN_MFA_ENFORCE=true with GATE_ADMIN_MFA unset: the feature is off
    // (adminMfaEnforceLive), and the row says only what the variable holds.
    withEnv({ GATE_ADMIN_MFA_ENFORCE: 'true', GATE_ADMIN_MFA: undefined }, () => {
      expect(featureGates.adminMfaEnforceLive()).toBe(false);
      expect(row('GATE_ADMIN_MFA_ENFORCE')).toEqual(expect.objectContaining({ set: true, value: 'true' }));
      expect(row('GATE_ADMIN_MFA_ENFORCE')).not.toHaveProperty('enabled');
    });
  });
});
