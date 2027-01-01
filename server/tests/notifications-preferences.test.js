jest.mock('express', () => ({
  Router: () => ({
    use: jest.fn(),
    get: jest.fn(),
    put: jest.fn(),
    post: jest.fn(),
  }),
}));
jest.mock('joi', () => ({}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/auth', () => ({ authenticate: jest.fn() }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/account-membership-email', () => ({
  sendAccountUpdated: jest.fn(),
}));

const db = require('../models/db');
const notificationsRoute = require('../routes/notifications');

const { notificationPrefsDbUpdates, stripPromotedEchoes, preferencePayload, preferenceChangeItems, CHANNEL_DB_COLUMNS } = notificationsRoute._private;
const { resolvePrimaryProfileId } = require('../services/account-properties');

describe('notification preference updates', () => {
  test.each([['email', 'push'], ['push', 'email']])('records an explicit request channel change: %s to %s', (before, after) => {
    expect(notificationPrefsDbUpdates({ requestChannel: after }, { request_channel: before }))
      .toEqual({ request_channel: after, request_channel_explicit: true });
  });

  test.each([false, null, true])('does not replace request provenance %s on an unchanged channel round trip', (explicit) => {
    expect(notificationPrefsDbUpdates({ requestChannel: 'email', weatherAlerts: false },
      { request_channel: 'email', request_channel_explicit: explicit }))
      .toEqual({ request_channel: 'email', weather_alerts: false });
    expect(notificationPrefsDbUpdates({ weatherAlerts: false },
      { request_channel: 'push', request_channel_explicit: explicit }))
      .toEqual({ weather_alerts: false });
  });

  test('clears stale billing contact name when billing email changes without a replacement name', () => {
    const updates = notificationPrefsDbUpdates(
      { billingEmail: 'new-ap@example.com' },
      {
        billing_email: 'old-ap@example.com',
        billing_contact_name: 'Old Accounts Payable',
      },
    );

    expect(updates).toEqual({
      billing_email: 'new-ap@example.com',
      billing_contact_name: null,
    });
  });

  test('preserves billing contact name when the billing email is unchanged', () => {
    const updates = notificationPrefsDbUpdates(
      { billingEmail: 'AP@Example.com' },
      {
        billing_email: 'ap@example.com',
        billing_contact_name: 'Accounts Payable',
      },
    );

    expect(updates).toEqual({
      billing_email: 'AP@Example.com',
    });
  });

  test('stores replacement billing contact name with a changed billing email', () => {
    const updates = notificationPrefsDbUpdates(
      {
        billingEmail: 'new-ap@example.com',
        billingContactName: 'New Accounts Payable',
      },
      {
        billing_email: 'old-ap@example.com',
        billing_contact_name: 'Old Accounts Payable',
      },
    );

    expect(updates).toEqual({
      billing_email: 'new-ap@example.com',
      billing_contact_name: 'New Accounts Payable',
    });
  });

  test('ignores billing contact name when no effective billing email exists', () => {
    const updates = notificationPrefsDbUpdates(
      { billingContactName: 'Accounts Payable' },
      {},
    );

    expect(updates).toEqual({});
  });

  test('updates billing contact name when existing billing email is present', () => {
    const updates = notificationPrefsDbUpdates(
      { billingContactName: 'Accounts Payable' },
      { billing_email: 'ap@example.com' },
    );

    expect(updates).toEqual({
      billing_contact_name: 'Accounts Payable',
    });
  });

  test('exposes the tech_arrived opt-out independently of tech_en_route', () => {
    // Read direction: a customer who muted en-route but kept arrival still
    // surfaces techArrived=true so the portal can render its own toggle.
    expect(preferencePayload({ tech_en_route: false, tech_arrived: true }))
      .toMatchObject({ techEnRoute: false, techArrived: true });
    // Default ON when the column is absent (mirrors tech_en_route).
    expect(preferencePayload({})).toMatchObject({ techArrived: true });

    // Write direction: techArrived maps to its own column and can be turned
    // off without touching tech_en_route.
    expect(notificationPrefsDbUpdates({ techArrived: false }))
      .toEqual({ tech_arrived: false });
    expect(notificationPrefsDbUpdates({ techEnRoute: false }))
      .toEqual({ tech_en_route: false });
  });

  test('exposes and persists the weather-alerts opt-out (property-alerts lane, codex #3390)', () => {
    // Read direction: default ON when the column is absent; an explicit
    // opt-out surfaces false so the portal toggle renders the real state.
    expect(preferencePayload({})).toMatchObject({ weatherAlerts: true });
    expect(preferencePayload({ weather_alerts: false })).toMatchObject({ weatherAlerts: false });

    // Write direction: weatherAlerts maps to its own column.
    expect(notificationPrefsDbUpdates({ weatherAlerts: false }))
      .toEqual({ weather_alerts: false });
  });

  test('maps per-notification delivery channels to their db columns', () => {
    const updates = notificationPrefsDbUpdates(
      {
        appointmentConfirmationChannel: 'email',
        serviceReminder72hChannel: 'both',
        serviceReminder24hChannel: 'sms',
        enRouteChannel: 'email',
        techArrivedChannel: 'both',
      },
      {},
    );

    expect(updates).toEqual({
      appointment_confirmation_channel: 'email',
      // Same contract for the confirmation channel:
      // any customer write is a deliberate choice, so the new-client text +
      // email promotion never overrides it.
      appointment_confirmation_channel_explicit: true,
      service_reminder_72h_channel: 'both',
      // Any explicit 72h channel write stamps the explicit-choice marker
      // (Codex #3588 P1) — the email-first promotion must never override a
      // deliberate delivery-method selection, Text included.
      service_reminder_72h_channel_explicit: true,
      service_reminder_24h_channel: 'sms',
      // Explicit-Text markers for the other routed notices (owner 2026-11-04): a customer write stamps the marker, Text included.
      service_reminder_24h_channel_explicit: true,
      en_route_channel: 'email',
      en_route_channel_explicit: true,
      tech_arrived_channel: 'both',
      tech_arrived_channel_explicit: true,
    });
  });

  test('stamps the confirmation channel as an explicit choice for every value, Text included, and only on a channel write', () => {
    for (const value of ['sms', 'email', 'both']) {
      expect(notificationPrefsDbUpdates({ appointmentConfirmationChannel: value }, {}))
        .toEqual({ appointment_confirmation_channel: value, appointment_confirmation_channel_explicit: true });
    }
    // An unrelated save never stamps (the default stays provenance-free).
    expect(notificationPrefsDbUpdates({ serviceReminder24hChannel: 'sms' }, {}))
      .not.toHaveProperty('appointment_confirmation_channel_explicit');
    expect(notificationPrefsDbUpdates({ smsEnabled: false }, {}))
      .not.toHaveProperty('appointment_confirmation_channel_explicit');
  });

  test('coerces an unrecognized channel value to sms', () => {
    const updates = notificationPrefsDbUpdates(
      { serviceReminder24hChannel: 'pigeon', enRouteChannel: 'fax', techArrivedChannel: 'carrier' },
      {},
    );

    expect(updates).toEqual({
      service_reminder_24h_channel: 'sms',
      service_reminder_24h_channel_explicit: true,
      en_route_channel: 'sms',
      en_route_channel_explicit: true,
      tech_arrived_channel: 'sms',
      tech_arrived_channel_explicit: true,
    });
  });

  test('exposes the tech-tracking delivery channels with sms defaults', () => {
    expect(preferencePayload({})).toMatchObject({ enRouteChannel: 'sms', techArrivedChannel: 'sms' });
    expect(preferencePayload({ en_route_channel: 'email', tech_arrived_channel: 'both' }))
      .toMatchObject({ enRouteChannel: 'email', techArrivedChannel: 'both' });
  });

  test('labels a tech-tracking delivery-channel change with its from/to channel names', () => {
    const items = preferenceChangeItems(
      { enRouteChannel: 'email', techArrivedChannel: 'both' },
      { en_route_channel: 'sms', tech_arrived_channel: 'sms' },
      { enRouteChannel: 'email', techArrivedChannel: 'both' },
      { scope: 'Account' },
    );

    expect(items).toEqual([
      {
        key: 'enRouteChannel',
        label: 'Tech En Route Alert — Delivery',
        oldValue: 'Text',
        newValue: 'Email',
        scope: 'Account',
      },
      {
        key: 'techArrivedChannel',
        label: 'Tech Arrived Alert — Delivery',
        oldValue: 'Text',
        newValue: 'Text & Email',
        scope: 'Account',
      },
    ]);
  });

  test('labels a delivery-channel change with its from/to channel names', () => {
    const items = preferenceChangeItems(
      { serviceReminder24hChannel: 'email' },
      { service_reminder_24h_channel: 'sms' },
      { serviceReminder24hChannel: 'email' },
      { scope: 'Account' },
    );

    expect(items).toEqual([{
      key: 'serviceReminder24hChannel',
      label: '24-Hour Service Reminder — Delivery',
      oldValue: 'Text',
      newValue: 'Email',
      scope: 'Account',
    }]);
  });

  test('labels a 72-hour reminder toggle for account.updated emails', () => {
    const items = preferenceChangeItems(
      { serviceReminder72h: false },
      { service_reminder_72h: true },
      { serviceReminder72h: false },
      { scope: 'Account' },
    );

    expect(items).toEqual([{
      key: 'serviceReminder72h',
      label: '72-Hour Appointment Reminder',
      oldValue: 'On',
      newValue: 'Off',
      scope: 'Account',
    }]);
  });
});

describe('account-level channel routing', () => {
  function customersChain(value) {
    const q = { where: jest.fn(() => q), first: jest.fn(async () => value) };
    return q;
  }

  test('resolvePrimaryProfileId resolves the account primary for a secondary-property session', async () => {
    db.mockImplementation(() => customersChain({ id: 'primary-1' }));
    const id = await resolvePrimaryProfileId({ customerId: 'secondary-1', customer: { account_id: 'acct-1' } });
    expect(id).toBe('primary-1');
  });

  test('resolvePrimaryProfileId falls back to the current customer when no primary profile is found', async () => {
    db.mockImplementation(() => customersChain(null));
    const id = await resolvePrimaryProfileId({ customerId: 'solo-1' });
    expect(id).toBe('solo-1');
  });

  test('resolvePrimaryProfileId throws on DB error when onError=throw (channel writes never save to wrong profile)', async () => {
    db.mockImplementation(() => ({ where: jest.fn().mockReturnThis(), first: jest.fn(async () => { throw new Error('db timeout'); }) }));
    await expect(resolvePrimaryProfileId({ customerId: 'secondary-1', customer: { account_id: 'acct-1' } }, db, { onError: 'throw' }))
      .rejects.toThrow('db timeout');
    const src = require('fs').readFileSync(require.resolve('../routes/notifications'), 'utf8');
    expect(src).toContain("resolvePrimaryProfileId(req, db, { onError: 'throw' })");
  });

  test('CHANNEL_DB_COLUMNS lists the account-level channel columns', () => {
    expect(CHANNEL_DB_COLUMNS).toEqual([
      'appointment_confirmation_channel',
      // The confirmation channel's explicit-choice stamp travels with it to
      // the primary-profile row.
      'appointment_confirmation_channel_explicit',
      'service_reminder_72h_channel',
      // The explicit-choice stamp routes to the primary-profile row WITH the
      // channel it describes — the reminder cron reads both from the
      // owner-resolved row (pre-push #3588 P1).
      'service_reminder_72h_channel_explicit',
      'service_reminder_24h_channel',
      // Explicit-Text markers for the routed notices travel with their channel
      // (app first on any device); the receipt marker is per charged row.
      'service_reminder_24h_channel_explicit',
      'en_route_channel',
      'en_route_channel_explicit',
      'tech_arrived_channel',
      'tech_arrived_channel_explicit',
      'service_complete_channel',
      'service_complete_channel_explicit',
      'push_enabled',
    ]);
  });
});

describe('account-level email capability for the channel select (#1995 E)', () => {
  const { accountEmailAvailable } = notificationsRoute._private;

  function mockCustomers(rows, { fail = false } = {}) {
    db.mockImplementation((table) => {
      if (table !== 'customers') throw new Error(`unexpected table ${table}`);
      return { whereIn: (col, ids) => ({ select: async () => { if (fail) throw new Error('boom'); return rows.filter((r) => ids.includes(String(r.id))); } }) };
    });
  }

  test('true when the account primary has an email even though the selected property has none', async () => {
    mockCustomers([{ id: 'prop-2', email: null }, { id: 'prop-1', email: 'lana@example.com' }]);
    expect(await accountEmailAvailable('prop-2', 'prop-1')).toBe(true);
  });

  test('false when neither row carries a deliverable-looking address or secondary has a malformed nonblank address', async () => {
    mockCustomers([{ id: 'prop-2', email: '' }, { id: 'prop-1', email: 'not-an-email' }]);
    expect(await accountEmailAvailable('prop-2', 'prop-1')).toBe(false);
    mockCustomers([{ id: 'prop-2', email: 'not-an-email' }, { id: 'prop-1', email: 'lana@example.com' }]);
    expect(await accountEmailAvailable('prop-2', 'prop-1')).toBe(false);
  });

  test('single-property account checks only its own row; a read failure fails closed', async () => {
    mockCustomers([{ id: 'prop-1', email: 'lana@example.com' }]);
    expect(await accountEmailAvailable('prop-1', 'prop-1')).toBe(true);
    mockCustomers([{ id: 'prop-1', email: 'lana@example.com' }], { fail: true });
    expect(await accountEmailAvailable('prop-1', 'prop-1')).toBe(false);
  });
});

describe('GATE_REMINDER_24H_ALWAYS_EMAIL portal sync and opt-out', () => {
  const prevGate = process.env.GATE_REMINDER_24H_ALWAYS_EMAIL;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_REMINDER_24H_ALWAYS_EMAIL;
    else process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = prevGate;
  });

  test('strict true only: unset/false/1/TRUE keep default 24h channel on sms', () => {
    for (const val of [undefined, '', 'false', '1', 'TRUE']) {
      if (val === undefined) delete process.env.GATE_REMINDER_24H_ALWAYS_EMAIL;
      else process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = val;
      expect(preferencePayload({ service_reminder_24h_channel: 'sms' }, { channelEmailAvailable: true }))
        .toMatchObject({ serviceReminder24hChannel: 'sms' });
    }
  });

  test('gate on: promotes default 24h channel to both without changing other channels, and honors opt-outs and push', () => {
    process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = 'true';
    expect(preferencePayload({
      appointment_confirmation_channel: 'sms',
      service_reminder_72h_channel: 'sms',
      service_reminder_24h_channel: 'sms',
      en_route_channel: 'sms',
      tech_arrived_channel: 'sms',
    }, { channelEmailAvailable: true })).toMatchObject({
      appointmentConfirmationChannel: 'sms',
      serviceReminder72hChannel: 'sms',
      serviceReminder24hChannel: 'both',
      enRouteChannel: 'sms',
      techArrivedChannel: 'sms',
    });

    // Respects no-email, sms_enabled=false, email_enabled=false, explicit Text choice, and App push
    expect(preferencePayload({ service_reminder_24h_channel: 'sms' }, { channelEmailAvailable: false }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
    expect(preferencePayload({ service_reminder_24h_channel: 'sms', sms_enabled: false }, { channelEmailAvailable: true }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
    expect(preferencePayload({ service_reminder_24h_channel: 'sms', email_enabled: false }, { channelEmailAvailable: true }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
    expect(preferencePayload({ service_reminder_24h_channel: 'sms', email_enabled: true }, { channelEmailAvailable: true, ownerEmailEnabled: false }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
    expect(preferencePayload({ service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: true }, { channelEmailAvailable: true }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
    expect(preferencePayload({ service_reminder_24h_channel: 'push' }, { appPreferences: true, channelEmailAvailable: true }))
      .toMatchObject({ serviceReminder24hChannel: 'push' });
    expect(preferencePayload({ service_reminder_24h_channel: 'push' }, { appPreferences: false, channelEmailAvailable: true }))
      .toMatchObject({ serviceReminder24hChannel: 'sms' });
  });

  test('gate on: tapping Text stamps explicit opt-out, renders sms on reload, and logs Text & Email -> Text', () => {
    process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = 'true';
    const beforeRow = { service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: false, email_enabled: true };
    const dbUpdates = notificationPrefsDbUpdates({ serviceReminder24hChannel: 'sms' }, beforeRow);
    expect(dbUpdates).toEqual({
      service_reminder_24h_channel: 'sms',
      service_reminder_24h_channel_explicit: true,
    });

    const afterPayload = preferencePayload({ ...beforeRow, ...dbUpdates }, { channelEmailAvailable: true });
    expect(afterPayload.serviceReminder24hChannel).toBe('sms');

    expect(preferenceChangeItems(
      { serviceReminder24hChannel: 'sms' },
      beforeRow,
      afterPayload,
      { scope: 'Account', channelEmailAvailable: true },
    )).toEqual([{
      key: 'serviceReminder24hChannel',
      label: '24-Hour Service Reminder — Delivery',
      oldValue: 'Text & Email',
      newValue: 'Text',
      scope: 'Account',
    }]);

    // Echoing 'both' on an already-promoted default produces no spurious change-log entry
    expect(preferenceChangeItems(
      { serviceReminder24hChannel: 'both' },
      beforeRow,
      { serviceReminder24hChannel: 'both' },
      { scope: 'Account', channelEmailAvailable: true },
    )).toEqual([]);
  });

  test('gate on: legacy echoed promoted both is stripped on unrelated saves so gate rollback and email_enabled=false still apply', () => {
    process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = 'true';
    const untouchedRow = { service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: false, sms_enabled: true, email_enabled: true };
    const updates = { weatherAlerts: false, serviceReminder24hChannel: 'both' };
    const channelDbUpdates = { service_reminder_24h_channel: 'both', service_reminder_24h_channel_explicit: true };

    stripPromotedEchoes(updates, channelDbUpdates, untouchedRow);
    expect(channelDbUpdates).toEqual({});
    expect(updates).toEqual({ weatherAlerts: false });

    // Deliberately choosing 'both' AFTER an explicit Text opt-out is NOT stripped
    const optedOutRow = { ...untouchedRow, service_reminder_24h_channel_explicit: true };
    const reoptUpdates = { serviceReminder24hChannel: 'both' };
    const reoptChannelDb = { service_reminder_24h_channel: 'both', service_reminder_24h_channel_explicit: true };
    stripPromotedEchoes(reoptUpdates, reoptChannelDb, optedOutRow);
    expect(reoptChannelDb).toEqual({ service_reminder_24h_channel: 'both', service_reminder_24h_channel_explicit: true });

    // Deliberately tapping 'sms' (opt-out) is NEVER stripped
    const optOutUpdates = { serviceReminder24hChannel: 'sms' };
    const optOutChannelDb = { service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: true };
    stripPromotedEchoes(optOutUpdates, optOutChannelDb, untouchedRow);
    expect(optOutChannelDb).toEqual({ service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: true });
  });
});

describe.each([
  ['on the way', 'GATE_EN_ROUTE_TEXT_AND_EMAIL', 'en_route_channel', 'enRouteChannel'],
  ['arrived', 'GATE_TECH_ARRIVED_TEXT_AND_EMAIL', 'tech_arrived_channel', 'techArrivedChannel'],
])('%s: Text & Email as the untouched default', (_name, gate, column, key) => {
  const GATES = ['GATE_EN_ROUTE_TEXT_AND_EMAIL', 'GATE_TECH_ARRIVED_TEXT_AND_EMAIL'];
  const saved = Object.fromEntries(GATES.map((g) => [g, process.env[g]]));
  const shown = (row, options = {}) => preferencePayload({ [column]: 'sms', ...row }, options)[key];

  beforeEach(() => { GATES.forEach((g) => delete process.env[g]); });
  afterEach(() => {
    GATES.forEach((g) => { if (saved[g] === undefined) delete process.env[g]; else process.env[g] = saved[g]; });
  });

  test('only exactly "true" switches it on, and only for this notice', () => {
    for (const value of ['', 'false', '1', 'TRUE']) {
      process.env[gate] = value;
      expect(shown()).toBe('sms');
    }
    process.env[gate] = 'true';
    expect(shown()).toBe('both');
    const other = key === 'enRouteChannel' ? 'techArrivedChannel' : 'enRouteChannel';
    expect(preferencePayload({}, {})[other]).toBe('sms');
  });

  test('a choice, an opt-out or no email keeps what the customer has', () => {
    process.env[gate] = 'true';
    expect(shown({ [`${column}_explicit`]: true })).toBe('sms');
    expect(shown({ sms_enabled: false })).toBe('sms');
    expect(shown({ email_enabled: false })).toBe('sms');
    expect(shown({}, { ownerEmailEnabled: false })).toBe('sms');
    expect(shown({}, { channelEmailAvailable: false })).toBe('sms');
    expect(shown({ [column]: 'email' })).toBe('email');
    expect(shown({ [column]: 'push' }, { appPreferences: true })).toBe('push');
    expect(shown({ [column]: 'push' }, { appPreferences: false })).toBe('sms');
  });

  test('saving another setting never turns the default into a choice', () => {
    process.env[gate] = 'true';
    const updates = { weatherAlerts: false, [key]: 'both' };
    const channelDbUpdates = { [column]: 'both', [`${column}_explicit`]: true };
    stripPromotedEchoes(updates, channelDbUpdates, { [column]: 'sms', [`${column}_explicit`]: false });
    expect(updates).toEqual({ weatherAlerts: false });
    expect(channelDbUpdates).toEqual({});
  });

  test('tapping Text is saved as a choice and logged', () => {
    process.env[gate] = 'true';
    const before = { [column]: 'sms', [`${column}_explicit`]: false };
    const dbUpdates = notificationPrefsDbUpdates({ [key]: 'sms' }, before);
    expect(dbUpdates).toEqual({ [column]: 'sms', [`${column}_explicit`]: true });
    const after = preferencePayload({ ...before, ...dbUpdates });
    expect(after[key]).toBe('sms');
    expect(preferenceChangeItems({ [key]: 'sms' }, before, after, { scope: 'Account' }))
      .toEqual([expect.objectContaining({ key, oldValue: 'Text & Email', newValue: 'Text' })]);
  });
});
